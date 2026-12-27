// What only a real database shows, beyond the contract: connections lost, starting without a database, stopping, idling
// and deleting.
import { sql } from "drizzle-orm"
import { Client, Pool } from "pg"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { messagingJobs } from "../../src/postgres/index.ts"
import { poolTransactions } from "../../src/postgres/transactions.ts"
import { type NetworkProxy, proxy } from "./proxy.ts"
import { commit, database, db, messagingOf, pause, recording, within } from "./support.ts"
import { outbox } from "./tables.ts"

let network: NetworkProxy

beforeEach(async () => {
    await db.execute(sql`TRUNCATE ${outbox}, ${messagingJobs}`)
    network = await proxy(database.connectionString)
})

afterEach(async () => {
    await network.close()
})

/** Long enough for the check at the start to end, so that it cannot relay what the test writes next. */
const settled = () => pause(500)

describe("messaging whose notification was lost", () => {
    it("should deliver what was written while its connections were cut, once they are back", async () => {
        // given
        const { handler, notes } = recording()
        await messagingOf({ database: { connectionString: network.uri }, handlers: [handler] }).start()
        await settled()
        network.cut()
        await commit("written while cut")
        await pause(300)

        // when
        network.restore()

        // then
        expect(await within(10_000, () => notes.includes("written while cut"))).toBe(true)
    })

    it("should notice a connection that died silently, and deliver what was written meanwhile", async () => {
        // given
        const { handler, notes } = recording()
        await messagingOf({
            // Only the listener's connection is open by then: the pool's are closed once idle.
            database: { connectionString: network.uri, idleTimeoutMillis: 50 },
            handlers: [handler],
            heartbeat: { everyMs: 1_000, timeoutMs: 300 },
        }).start()
        await settled()

        // when
        network.freeze()
        await commit("written while frozen")

        // then
        expect(await within(10_000, () => notes.includes("written while frozen"))).toBe(true)
    })

    it("should deliver at its regular check what notified no one", async () => {
        // given
        const { handler, notes } = recording()
        await messagingOf({ handlers: [handler], checkEveryMs: 1_000 }).start()
        await settled()

        // when
        await db.execute(sql`ALTER TABLE ${outbox} DISABLE TRIGGER USER`)
        try {
            await commit("notified no one")
        } finally {
            await db.execute(sql`ALTER TABLE ${outbox} ENABLE TRIGGER USER`)
        }

        // then
        expect(await within(5_000, () => notes.includes("notified no one"))).toBe(true)
    })

    it("should relay again soon after its transaction failed, not only at its regular check", async () => {
        // given
        const { handler, notes } = recording()
        await messagingOf({ handlers: [handler] }).start()
        await settled()
        await db.execute(sql`ALTER TABLE ${outbox} RENAME COLUMN relayed_at TO gone`)

        // when
        try {
            await db.execute(
                sql`INSERT INTO ${outbox} (id, type, subject, payload) VALUES (gen_random_uuid(), 'testing:noted', 's', '{"note": "relayed on a retry"}')`,
            )
            await pause(300)
        } finally {
            await db.execute(sql`ALTER TABLE ${outbox} RENAME COLUMN gone TO relayed_at`)
        }

        // then
        expect(await within(10_000, () => notes.includes("relayed on a retry"))).toBe(true)
    })
})

describe("a transaction whose connection is lost", () => {
    // An error event nobody hears would end the process; Vitest fails the run on one.
    it("should fail, and nothing else", async () => {
        // given
        const through = new Pool({ connectionString: network.uri })

        // when
        const transaction = poolTransactions(through).transaction(async tx => {
            network.cut()
            await pause(200)
            await tx.query("SELECT 1")
        })

        // then
        await expect(transaction).rejects.toThrow()
        await through.end()
    })
})

describe("messaging started while the database is away", () => {
    it("should start once the database is back, and deliver what waited", async () => {
        // given
        const { handler, notes } = recording()
        await commit("waited")
        network.cut()
        const started = messagingOf({ database: { connectionString: network.uri }, handlers: [handler] }).start()
        await pause(300)

        // when
        network.restore()

        // then
        await started
        expect(await within(10_000, () => notes.includes("waited"))).toBe(true)
    })

    it("should stop without having started", async () => {
        // given
        network.cut()
        const messaging = messagingOf({ database: { connectionString: network.uri } })
        const started = messaging.start()
        await pause(300)
        const stopping = Date.now()

        // when
        await messaging.stop()

        // then
        await started
        expect(Date.now() - stopping).toBeLessThan(1_000)
    })
})

describe("messaging stopped", () => {
    const stateOfJob = async () => (await db.select({ state: messagingJobs.state }).from(messagingJobs))[0]?.state

    it.each([
        ["let an attempt that ends in time settle its job", 300, 5_000, "done"],
        ["leave a job whose attempt does not end in time to its timeout", 3_000, 300, "processing"],
    ] as const)("should %s", async (_, attemptMs, withinMs, expected) => {
        // given
        let begun = false
        const { handler } = recording(async () => {
            begun = true
            await pause(attemptMs)
        })
        const messaging = messagingOf({ handlers: [handler] })
        await messaging.start()
        await commit("running")
        await within(5_000, () => begun)
        const stopping = Date.now()

        // when
        await messaging.stop({ withinMs })

        // then
        expect(await stateOfJob()).toBe(expected)
        expect(Date.now() - stopping).toBeLessThan(withinMs + 500)
    })
})

describe("messaging idle", () => {
    it("should send no query while nothing is due", async () => {
        // given
        const observer = new Client(database)
        await observer.connect()
        await messagingOf({
            database: { ...database, application_name: "idle" },
            handlers: [recording().handler],
        }).start()
        await pause(1_000)
        const lastQuery = async () =>
            (
                await observer.query<{ last: Date | null }>(
                    "SELECT max(query_start) AS last FROM pg_stat_activity WHERE application_name = 'idle'",
                )
            ).rows[0]?.last?.getTime()
        const before = await lastQuery()

        // when
        await pause(3_000)

        // then
        const after = await lastQuery()
        await observer.end()
        expect(before).toBeDefined()
        expect(after).toBe(before)
    })
})

describe("messaging's finished jobs", () => {
    it("should be deleted once kept long enough, others never", async () => {
        // given
        const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)
        const job = (queue: string, state: "waiting" | "processing" | "done" | "dead", finishedAt: Date | null) => ({
            queue,
            messageId: crypto.randomUUID(),
            message: {},
            state,
            finishedAt,
            timeoutAt: state === "processing" ? daysAgo(8) : null,
        })
        await db
            .insert(messagingJobs)
            .values([
                job("done-long-ago", "done", daysAgo(8)),
                job("dead-long-ago", "dead", daysAgo(8)),
                job("done-lately", "done", daysAgo(6)),
                job("dead-lately", "dead", daysAgo(6)),
                job("processing", "processing", null),
                job("waiting", "waiting", null),
            ])

        // when
        await messagingOf({ keepFinishedDays: 7 }).start()
        await settled()

        // then
        const kept = await db.select({ queue: messagingJobs.queue }).from(messagingJobs).orderBy(messagingJobs.queue)
        expect(kept.map(({ queue }) => queue)).toEqual(["dead-lately", "done-lately", "processing", "waiting"])
    })
})
