// The bus. The worker claims, in one short transaction, the earliest due job of each handler not busy, and runs each
// handler outside it: one job at a time per handler, handlers side by side. That holds per process: two processes, on a
// deploy, may each run one of the same handler.
//
// It is woken by the relay, by an attempt that settled and by one timer, set to the earliest moment a job falls due or an
// attempt times out: nothing asks the database for work while nothing is due.
import type { Pool, PoolClient } from "pg"
import { z } from "zod"
import { coalesced } from "../coalesced.ts"
import { isSlot } from "../cron.ts"
import { DEAD_LETTER_QUEUE, DEFAULT_TIMEOUT_SECONDS, retryDelaySeconds } from "../handler.ts"
import { Envelope } from "../message.ts"
import type { DeadLetterHandler, Handler, ScheduledTask } from "../ports.ts"
import type { BusPublisher } from "../relay.ts"
import { addFirings, successorsOf } from "./firings.ts"
import { JOBS_TABLE } from "./names.ts"
import { createTimer } from "./timer.ts"
import { poolTransactions } from "./transactions.ts"

const PUBLISH = `
INSERT INTO ${JOBS_TABLE} (queue, message_id, message)
SELECT * FROM unnest($1::text[], $2::uuid[], $3::jsonb[])
ON CONFLICT DO NOTHING`

/** Writes one job per handler subscribed to each message, in the relay's transaction; a repeat changes nothing. */
export const jobsPublisher = (handlers: readonly Handler[]): BusPublisher<PoolClient> => ({
    publish: async (tx, envelopes) => {
        const jobs = envelopes.flatMap(envelope =>
            handlers.filter(({ type }) => type === envelope.type).map(({ queue }) => ({ queue, envelope })),
        )
        if (jobs.length > 0) {
            await tx.query(PUBLISH, [
                jobs.map(({ queue }) => queue),
                jobs.map(({ envelope }) => envelope.id),
                jobs.map(({ envelope }) => JSON.stringify(envelope)),
            ])
        }
    },
})

/** What a dead letter's job holds: the dead job's queue, its message's type and id. */
const DeadLetter = z.object({ queue: z.string(), type: z.string(), id: z.string() })

/** The type and id a dead job's message names, read leniently: a message no handler could parse dies too. */
const Named = z.object({ type: z.string().optional(), id: z.string().optional() })

/** A claimed job: a message's, or a Firing's, holding its Slot instead. */
type ClaimedJob = { id: string; queue: string; message: unknown; slot: Date | null; attempts: number }

/** How soon a claim that failed, the database away, is tried again. */
const CLAIM_AGAIN_MS = 5_000

/** When a job next needs the worker: a waiting one when due, a processing one when its attempt times out. */
const NEXT_AT = `CASE WHEN state = 'waiting' THEN due_at ELSE timeout_at END`

/** A processing job whose attempt timed out: it counts as failed. */
const TIMED_OUT = `state = 'processing' AND timeout_at <= clock_timestamp()`

/**
 * Claims, of each queue named with its timeout, the earliest due job, and answers the earliest moment a job of the
 * others falls due or times out, so that the timer wakes for it, and whether an attempt of any queue named timed out:
 * one statement, one short transaction. A job it skipped, another transaction holding it, or one timed out, is looked
 * at again a second later, not at once.
 */
const CLAIM = `
WITH idle AS (
    SELECT * FROM unnest($1::text[], $2::float8[]) AS idle(queue, timeout_seconds)
), claimable AS (
    SELECT job.id, idle.timeout_seconds FROM idle
    CROSS JOIN LATERAL (
        SELECT id FROM ${JOBS_TABLE}
        WHERE queue = idle.queue AND state = 'waiting' AND due_at <= clock_timestamp()
        ORDER BY due_at LIMIT 1
        FOR UPDATE SKIP LOCKED
    ) AS job
), claimed AS (
    UPDATE ${JOBS_TABLE} AS jobs
    SET state = 'processing', attempts = jobs.attempts + 1,
        timeout_at = clock_timestamp() + make_interval(secs => claimable.timeout_seconds)
    FROM claimable WHERE jobs.id = claimable.id
    RETURNING jobs.id, jobs.queue, jobs.message, jobs.slot, jobs.attempts
)
SELECT id, queue, message, slot, attempts, NULL::timestamptz AS next_due, NULL::boolean AS timed_out FROM claimed
UNION ALL
SELECT NULL, NULL, NULL, NULL, NULL,
    (SELECT min(CASE WHEN ${NEXT_AT} <= clock_timestamp() THEN clock_timestamp() + interval '1 second' ELSE ${NEXT_AT} END)
     FROM ${JOBS_TABLE}
     WHERE state IN ('waiting', 'processing') AND queue = ANY($1::text[]) AND queue NOT IN (SELECT queue FROM claimed)),
    EXISTS (SELECT FROM ${JOBS_TABLE} WHERE ${TIMED_OUT} AND queue = ANY($1::text[]))`

/** The jobs of the queues named whose attempt timed out, none another transaction holds. */
const TIMED_OUT_JOBS = `
SELECT id, queue, message, slot, attempts FROM ${JOBS_TABLE}
WHERE ${TIMED_OUT} AND queue = ANY($1::text[])
FOR UPDATE SKIP LOCKED`

/** The job of an attempt, only while the attempt is still its latest: none settles a job retried since. */
const LATEST_ATTEMPT = `state = 'processing' AND id = $1 AND attempts = $2`

const DONE = `UPDATE ${JOBS_TABLE} SET state = 'done', timeout_at = NULL, finished_at = clock_timestamp() WHERE ${LATEST_ATTEMPT}`

const RETRY = `UPDATE ${JOBS_TABLE} SET state = 'waiting', timeout_at = NULL, due_at = clock_timestamp() + make_interval(secs => $3) WHERE ${LATEST_ATTEMPT}`

const DEAD = `UPDATE ${JOBS_TABLE} SET state = 'dead', timeout_at = NULL, finished_at = clock_timestamp() WHERE ${LATEST_ATTEMPT}`

const DEAD_LETTER = `INSERT INTO ${JOBS_TABLE} (queue, message_id, message) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`

export type Worker = {
    /** Claims what is due soon: once more after the pass running, if one is. */
    wake: () => void
    /** Claims nothing more, and waits for the attempts running to settle. */
    stop: () => Promise<void>
}

export const createWorker = ({
    pool,
    handlers,
    scheduledTasks,
    deadLetters,
    retryLimit,
}: {
    pool: Pool
    handlers: readonly Handler[]
    scheduledTasks: readonly ScheduledTask[]
    deadLetters: DeadLetterHandler
    retryLimit: number
}): Worker => {
    const work = new Map<string, { run: (job: ClaimedJob) => Promise<void>; timeoutSeconds: number }>(
        handlers.map(({ queue, handle, timeoutSeconds }) => [
            queue,
            { run: ({ message }) => handle(Envelope.parse(message)), timeoutSeconds },
        ]),
    )
    work.set(DEAD_LETTER_QUEUE, {
        run: ({ message }) => deadLetters(DeadLetter.parse(message)),
        timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    })
    const tasks = new Map(scheduledTasks.map(task => [task.name, task]))
    for (const task of scheduledTasks) {
        const { name, run, timeoutSeconds } = task
        work.set(name, {
            run: async ({ slot }) => {
                if (slot === null) {
                    throw new Error(`A job of scheduled task ${name} holds no Slot`)
                }
                // Written by a process still on an older cron, a deploy overlapping: no Slot of this one, so not called.
                if (!isSlot(task, slot)) {
                    // LOG: warn, a Firing skipped: no Slot of its task's cron.
                    return
                }
                await run(slot)
            },
            timeoutSeconds,
        })
    }
    const transactions = poolTransactions(pool)
    /**
     * Each queue's attempt running, and when it times out: until then its queue claims nothing more. Past it, the queue
     * claims again beside the attempt, which a timeout does not stop.
     */
    const busy = new Map<string, { attempt: ClaimedJob; timesOutAt: number }>()
    const attempts = new Set<Promise<void>>()

    /** What a dead job's dead letter holds: a dead Firing names its scheduled task and its Slot. */
    const deadLetterOf = (job: ClaimedJob) => {
        if (job.slot !== null) {
            return { queue: job.queue, type: "firing", id: job.slot.toISOString() }
        }
        const named = Named.safeParse(job.message).data
        return { queue: job.queue, type: named?.type ?? "unknown", id: named?.id ?? job.id }
    }

    /** Settles a failed attempt in `tx`: its job retried later or, out of retries, dead. */
    const failIn = async (tx: PoolClient, job: ClaimedJob) => {
        // A dead letter is retried without end: none is lost.
        if (job.queue === DEAD_LETTER_QUEUE || job.attempts <= retryLimit) {
            await tx.query(RETRY, [job.id, job.attempts, retryDelaySeconds(job.attempts)])
            return
        }
        const { rowCount } = await tx.query(DEAD, [job.id, job.attempts])
        if (rowCount === 1) {
            // LOG: error, once committed, a job on `job.queue` ran out of retries.
            // In the same transaction, so that no job dies unheard.
            await tx.query(DEAD_LETTER, [DEAD_LETTER_QUEUE, job.id, deadLetterOf(job)])
        }
    }

    const attempt = async (job: ClaimedJob) => {
        try {
            try {
                await work.get(job.queue)?.run(job)
            } catch {
                // LOG: warn, an attempt on `job.queue` failed, `job.attempts` so far.
                await transactions.transaction(tx => failIn(tx, job))
                return
            }
            const { rowCount } = await pool.query(DONE, [job.id, job.attempts])
            if (rowCount === 0) {
                // LOG: warn, an attempt ended after another had begun, its timeout too short; it settles nothing.
            }
        } catch {
            // LOG: error, settling a job failed; it stays processing until its timeout, then is tried again.
        }
    }

    /**
     * Fails each job of `queues` whose attempt timed out, as a thrown attempt does, those a dead process left too. Answers
     * how many: none where another process holds them.
     */
    const timeOut = (queues: readonly string[]) =>
        transactions.transaction(async tx => {
            const { rows } = await tx.query<ClaimedJob>(TIMED_OUT_JOBS, [queues])
            for (const job of rows) {
                // LOG: warn, an attempt on `job.queue` timed out.
                await failIn(tx, job)
            }
            return rows.length
        })

    const timer = createTimer(() => passes.run())

    /**
     * Sets the timer to the earliest of `due` and the timeouts to come of the attempts running. One past it is left to
     * `due`: its queue is idle, and its job's timeout in the database the claim looks at.
     */
    const wakeAt = (due: Date | null | undefined) => {
        const now = Date.now()
        const moments = [...busy.values()].map(({ timesOutAt }) => timesOutAt).filter(moment => moment > now)
        if (due) {
            moments.push(due.getTime())
        }
        timer.set(moments.length === 0 ? undefined : new Date(Math.min(...moments)))
    }

    const pass = async () => {
        const now = Date.now()
        const idle = [...work.keys()].filter(queue => (busy.get(queue)?.timesOutAt ?? now) <= now)
        if (idle.length === 0) {
            // Each queue settles, and wakes the worker then, or times out.
            wakeAt(undefined)
            return
        }
        const timeouts = new Map(idle.map(queue => [queue, work.get(queue)?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS]))
        // A Firing claimed the first time writes its successor in the claim's transaction: a task that keeps failing
        // still gets its next Slot.
        const rows = await transactions.transaction(async tx => {
            const claim = await tx.query<ClaimedJob & { next_due: Date | null; timed_out: boolean | null }>(CLAIM, [
                idle,
                [...timeouts.values()],
            ])
            await addFirings(tx, successorsOf(claim.rows, tasks))
            return claim.rows
        })
        let due: Date | null = null
        for (const { next_due, timed_out, ...job } of rows) {
            if (job.id === null) {
                due = next_due
                // What it retried may be due already: claimed once more.
                if (timed_out && (await timeOut(idle)) > 0) {
                    passes.run()
                }
                continue
            }
            const timeoutSeconds = timeouts.get(job.queue) ?? DEFAULT_TIMEOUT_SECONDS
            busy.set(job.queue, { attempt: job, timesOutAt: Date.now() + timeoutSeconds * 1_000 })
            const running: Promise<void> = attempt(job).finally(() => {
                // Only its own: past its timeout, its queue may run another attempt already.
                if (busy.get(job.queue)?.attempt === job) {
                    busy.delete(job.queue)
                }
                attempts.delete(running)
                passes.run()
            })
            attempts.add(running)
        }
        wakeAt(due)
    }

    const passes = coalesced(async () => {
        try {
            await pass()
        } catch {
            // LOG: error, claiming jobs failed; it tries again.
            timer.set(new Date(Date.now() + CLAIM_AGAIN_MS))
        }
    })

    return {
        wake: passes.run,
        stop: async () => {
            await passes.stop()
            timer.set(undefined)
            await Promise.all(attempts)
        },
    }
}
