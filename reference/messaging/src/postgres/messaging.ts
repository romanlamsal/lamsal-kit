import { Pool, type PoolClient, type PoolConfig } from "pg"
import { coalesced } from "../coalesced.ts"
import { assertOwnQueues, RETRY_LIMIT, retryDelaySeconds } from "../handler.ts"
import type { DeadLetterHandler, Handler, Messaging, OutboxReader, ScheduledTask } from "../ports.ts"
import { createRelay } from "../relay.ts"
import { cleanUp } from "./cleanup.ts"
import { reconcileFirings } from "./firings.ts"
import { HEARTBEAT, type Heartbeat, type Listener, listen } from "./listener.ts"
import { OUTBOX_CHANNEL } from "./names.ts"
import { poolTransactions } from "./transactions.ts"
import { createWorker, jobsPublisher } from "./worker.ts"

/** The longest wait between two tries to start. */
const START_LONGEST_WAIT_SECONDS = 30

/** Within the 10 s a container usually gets between `SIGTERM` and `SIGKILL`. */
const STOP_WITHIN_MS = 8_000

/** Whether `work` settled within `ms`. */
const settledWithin = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), Math.max(ms, 0))
    })
    const settled = await Promise.race([
        work.then(
            () => true,
            () => true,
        ),
        late,
    ])
    clearTimeout(timer)
    return settled
}

/** The relay, the bus and the clock, of the one process that runs them. Throws where two handlers share a queue. */
export const postgresMessaging = ({
    database,
    outboxes,
    handlers,
    scheduledTasks = [],
    deadLetters,
    retryLimit = RETRY_LIMIT,
    keepFinishedDays = 30,
    checkEveryMs = 30 * 60_000,
    heartbeat = HEARTBEAT,
}: {
    /** Held as a session by the listener: see `listen`. */
    database: PoolConfig
    outboxes: readonly OutboxReader<PoolClient>[]
    handlers: readonly Handler[]
    scheduledTasks?: readonly ScheduledTask[]
    deadLetters: DeadLetterHandler
    /** How many times a failed delivery is retried, about a day's worth by default. */
    retryLimit?: number | undefined
    /** How long done and dead jobs are kept. */
    keepFinishedDays?: number
    /** How often every outbox is checked, notified or not, and old jobs are deleted. */
    checkEveryMs?: number
    heartbeat?: Heartbeat
}): Messaging => {
    assertOwnQueues(handlers, scheduledTasks)
    const pool = new Pool({ connectionTimeoutMillis: 10_000, ...database, max: 3 })
    pool.on("error", () => {
        // LOG: warn, an idle connection was lost; the pool replaces it.
    })
    const transactions = poolTransactions(pool)
    const worker = createWorker({ pool, handlers, scheduledTasks, deadLetters, retryLimit })
    const relay = createRelay({ transactions, outboxes, bus: jobsPublisher(handlers), onRelayed: worker.wake })
    const cleaning = coalesced(() => cleanUp(pool, scheduledTasks, keepFinishedDays))
    // The worker too: another process may have written a job.
    const wake = () => {
        relay.wake()
        worker.wake()
    }

    const stopping = new AbortController()
    let listener: Listener | undefined
    let checking: NodeJS.Timeout | undefined

    /** Waits, or until stopped. */
    const wait = (seconds: number) =>
        new Promise<void>(resolve => {
            const done = () => {
                clearTimeout(timer)
                stopping.signal.removeEventListener("abort", done)
                resolve()
            }
            const timer = setTimeout(done, seconds * 1000)
            stopping.signal.addEventListener("abort", done)
        })

    const run = async () => {
        for (let failures = 1; !stopping.signal.aborted; failures++) {
            try {
                // Before anything wakes the worker, so that it claims no Firing of an older cron.
                await reconcileFirings(transactions, scheduledTasks)
                // Listening before the first check: what is written between the two is not missed.
                listener = await listen(database, OUTBOX_CHANNEL, { notified: wake, reconnected: wake }, heartbeat)
                break
            } catch {
                // LOG: error, messaging could not start yet; it tries again.
                await wait(Math.min(retryDelaySeconds(failures), START_LONGEST_WAIT_SECONDS))
            }
        }
        if (stopping.signal.aborted) {
            return
        }
        // A notification is lost while nobody listens: every outbox is checked regularly as well.
        const check = () => {
            wake()
            cleaning.run()
        }
        checking = setInterval(check, checkEveryMs)
        check()
    }

    const windDown = async () => {
        await started
        clearInterval(checking)
        await listener?.stop()
        await Promise.all([cleaning.stop(), relay.stop()])
        await worker.stop()
    }

    const end = async (withinMs: number) => {
        const deadline = Date.now() + withinMs
        stopping.abort()
        if (!(await settledWithin(windDown(), withinMs))) {
            // LOG: warn, stopped with attempts still running; their jobs are tried again after their timeout.
        }
        // An attempt still running cannot settle its job any more.
        await settledWithin(pool.end(), deadline - Date.now())
    }

    let started: Promise<void> | undefined
    let stopped: Promise<void> | undefined
    return {
        start: () => {
            started ??= run()
            return started
        },
        stop: ({ withinMs = STOP_WITHIN_MS } = {}) => {
            stopped ??= end(withinMs)
            return stopped
        },
    }
}
