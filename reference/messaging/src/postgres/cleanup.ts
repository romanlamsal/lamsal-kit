import type { Pool } from "pg"
import type { ScheduledTask } from "../ports.ts"
import { JOBS_TABLE } from "./names.ts"

/** Finished jobs hold whole messages, personal data too: how long they are kept is the project's to decide. */
const DELETE_FINISHED = `
DELETE FROM ${JOBS_TABLE}
WHERE state IN ('done', 'dead') AND finished_at < clock_timestamp() - make_interval(days => $1::int)`

/**
 * The Firings no scheduled task will ever take: their task is gone. One an attempt may still run, in a process on the
 * older code, stays until its timeout.
 */
const DELETE_ORPHANED_FIRINGS = `
DELETE FROM ${JOBS_TABLE}
WHERE slot IS NOT NULL AND queue <> ALL($1::text[])
    AND (state = 'waiting' OR (state = 'processing' AND timeout_at <= clock_timestamp()))`

/** Never deletes a message's job that is not finished. Failing, it leaves the rest to the next regular check. */
export const cleanUp = async (pool: Pool, tasks: readonly ScheduledTask[], keepFinishedDays: number): Promise<void> => {
    try {
        await pool.query(DELETE_FINISHED, [keepFinishedDays])
        await pool.query(DELETE_ORPHANED_FIRINGS, [tasks.map(({ name }) => name)])
    } catch {
        // LOG: error, deleting finished jobs or orphaned Firings failed.
    }
}
