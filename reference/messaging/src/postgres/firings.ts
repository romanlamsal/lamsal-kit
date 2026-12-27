// The clock. A task's next Firing waits as a job due at its Slot, on a queue of the task's name; the worker claims it as
// any job. A Firing is no message: it passes no outbox and holds only its Slot.
import type { PoolClient } from "pg"
import { isSlot, slotAfter } from "../cron.ts"
import type { ScheduledTask, Transactions } from "../ports.ts"
import { CLOCK_LOCK, JOBS_TABLE } from "./names.ts"

type Firing = { queue: string; slot: Date }

const WAITING_FIRINGS = `
SELECT id, queue, slot, attempts FROM ${JOBS_TABLE}
WHERE slot IS NOT NULL AND state = 'waiting' AND queue = ANY($1::text[])`

const LATEST_CLAIMED = `
SELECT queue, max(slot) AS slot FROM ${JOBS_TABLE}
WHERE slot IS NOT NULL AND attempts > 0 AND queue = ANY($1::text[])
GROUP BY queue`

const REMOVE = `DELETE FROM ${JOBS_TABLE} WHERE id = ANY($1::uuid[]) AND state = 'waiting'`

const ADD = `
INSERT INTO ${JOBS_TABLE} (queue, slot, due_at)
SELECT queue, slot, slot FROM unnest($1::text[], $2::timestamptz[]) AS firing(queue, slot)
ON CONFLICT DO NOTHING`

/** Writes each Firing, due at its Slot; one written before changes nothing. */
export const addFirings = async (tx: PoolClient, firings: readonly Firing[]): Promise<void> => {
    if (firings.length > 0) {
        await tx.query(ADD, [firings.map(({ queue }) => queue), firings.map(({ slot }) => slot)])
    }
}

/**
 * The Firings to write in the transaction of a claim: written there, not once the task succeeded, so that one that keeps
 * failing still gets its next Slot. The next is the first after the claimed Slot and after now, so Slots missed collapse
 * into the one claimed. A retry's successor was written by its first claim.
 */
export const successorsOf = (
    claimed: readonly { queue: string; slot: Date | null; attempts: number }[],
    tasks: ReadonlyMap<string, ScheduledTask>,
): Firing[] =>
    claimed.flatMap(({ queue, slot, attempts }) => {
        const task = tasks.get(queue)
        return task === undefined || slot === null || attempts !== 1
            ? []
            : [{ queue, slot: slotAfter(task, new Date(Math.max(slot.getTime(), Date.now()))) }]
    })

/**
 * At a start: removes the waiting Firings an older cron of their task wrote, and writes the next Firing of each task that
 * has none. A missed Firing stays, to be called once. Two processes starting at once take turns.
 */
export const reconcileFirings = (transactions: Transactions<PoolClient>, tasks: readonly ScheduledTask[]) =>
    transactions.transaction(async tx => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [CLOCK_LOCK])
        const names = tasks.map(({ name }) => name)
        const { rows } = await tx.query<{ id: string; queue: string; slot: Date; attempts: number }>(WAITING_FIRINGS, [
            names,
        ])
        const claimed = await tx.query<{ queue: string; slot: Date }>(LATEST_CLAIMED, [names])
        const latestClaimed = new Map(claimed.rows.map(({ queue, slot }) => [queue, slot.getTime()]))
        const now = Date.now()
        const stale: string[] = []
        const missing: Firing[] = []
        for (const task of tasks) {
            // After the latest claimed too: this process's clock may be behind the database's, by which it was due.
            const next = slotAfter(task, new Date(Math.max(now, latestClaimed.get(task.name) ?? 0)))
            const firings = rows.filter(({ queue }) => queue === task.name)
            // One never claimed is stale, too, where the cron has an earlier Slot: an older cron's, by chance a Slot of
            // this one.
            const isStale = ({ slot, attempts }: { slot: Date; attempts: number }) =>
                !isSlot(task, slot) || (attempts === 0 && slot > next)
            stale.push(...firings.filter(isStale).map(({ id }) => id))
            // One being retried waits beside its successor: only one never claimed is the task's next.
            if (!firings.some(firing => firing.attempts === 0 && !isStale(firing))) {
                missing.push({ queue: task.name, slot: next })
            }
        }
        await tx.query(REMOVE, [stale])
        await addFirings(tx, missing)
    })
