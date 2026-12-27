// The clock beyond the contract: Slots truly missed, crons changed, tasks removed. Time passing is stood in for by moving
// the waiting Firings.
import { sql } from "drizzle-orm"
import { beforeEach, describe, expect, it } from "vitest"
import { defineScheduledTask, type ScheduledTask } from "../../src/index.ts"
import { messagingJobs } from "../../src/postgres/index.ts"
import { db, messagingOf, notify, pause, within } from "./support.ts"

/** A task under one name, recording the Slot of each call. */
const recording = (cron: string) => {
    const calls: Date[] = []
    return { calls, task: defineScheduledTask("testing.task", cron, async slot => void calls.push(slot)) }
}

/** Runs a process with `tasks` that has stopped again. */
const ranOnce = async (...tasks: ScheduledTask[]) => {
    const messaging = messagingOf({ scheduledTasks: tasks })
    await messaging.start()
    await messaging.stop()
}

beforeEach(async () => {
    await db.execute(sql`TRUNCATE ${messagingJobs}`)
})

describe("the clock on Postgres", () => {
    it("should call a Firing that waited through an hour without a process once, with its Slot", async () => {
        // given
        const { task, calls } = recording("* * * * *")
        await ranOnce(task)
        const [missed] = await db
            .update(messagingJobs)
            .set({ slot: sql`slot - interval '1 hour'`, dueAt: sql`slot - interval '1 hour'` })
            .returning({ slot: messagingJobs.slot })

        // when
        await messagingOf({ scheduledTasks: [task] }).start()

        // then
        await within(5_000, () => calls.length > 0)
        await pause(1_000)
        expect(calls).toEqual([missed?.slot])
    })

    it("should skip a Firing of an older cron written by a process still running it", async () => {
        // given
        const { task, calls } = recording("0 3 * * *")
        await messagingOf({ scheduledTasks: [task] }).start()

        // when
        await db.insert(messagingJobs).values({ queue: task.name, slot: new Date("2026-01-01T10:07:00Z") })
        await notify()

        // then
        await pause(1_000)
        expect(calls).toEqual([])
    })

    it("should replace the waiting Firing of a cron changed since", async () => {
        // given
        await ranOnce(recording("0 3 1 1 *").task)

        // when
        await ranOnce(recording("* * * * *").task)

        // then
        const waiting = await db.select({ slot: messagingJobs.slot }).from(messagingJobs)
        expect(waiting.map(({ slot }) => (slot?.getTime() ?? 0) <= Date.now() + 60_000)).toEqual([true])
    })

    it("should delete the Firings of a task removed, but one an older process may still run", async () => {
        // given
        const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000)
        const slot = new Date("2026-01-01T03:00:00Z")
        await db.insert(messagingJobs).values([
            { queue: "removed.waiting", slot },
            { queue: "removed.stuck", slot, state: "processing", timeoutAt: minutesFromNow(-1) },
            { queue: "removed.running", slot, state: "processing", timeoutAt: minutesFromNow(1) },
        ])

        // when
        await messagingOf().start()
        await pause(500)

        // then
        const left = await db.select({ queue: messagingJobs.queue }).from(messagingJobs)
        expect(left).toEqual([{ queue: "removed.running" }])
    })
})
