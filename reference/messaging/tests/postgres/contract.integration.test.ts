import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import type { Pool, PoolClient } from "pg"
import { Pool as PgPool } from "pg"
import { afterAll } from "vitest"
import type { Handler, Transactions } from "../../src/index.ts"
import {
    type DrizzleTransaction,
    messagingJobs,
    OUTBOX_CHANNEL,
    postgresMessageClaims,
    postgresMessaging,
    postgresOutbox,
    postgresOutboxReader,
} from "../../src/postgres/index.ts"
import { poolTransactions } from "../../src/postgres/transactions.ts"
import { jobsPublisher } from "../../src/postgres/worker.ts"
import type { Harness, Notes } from "../contract/harness.ts"
import { messagingContract } from "../contract/messaging.contract.ts"
import { database, db, notify, pause, pool } from "./support.ts"
import { claims, notes, outbox } from "./tables.ts"

const elsewhere = new PgPool({ ...database, max: 2 })

afterAll(async () => {
    await elsewhere.end()
})

const drizzleTransactions = (client: Pool): Transactions<DrizzleTransaction> => ({
    transaction: work => drizzle({ client }).transaction(tx => work(tx)),
})

const postgresNotes: Notes<DrizzleTransaction> = {
    add: async (tx, note) => {
        await tx.insert(notes).values({ key: crypto.randomUUID(), note })
    },
    keepNewest: async (tx, subject, revision, note) => {
        await tx
            .insert(notes)
            .values({ key: subject, revision, note })
            .onConflictDoUpdate({
                target: notes.key,
                set: { revision, note },
                setWhere: sql`${notes.revision} < ${revision}`,
            })
    },
    list: async () => (await db.select().from(notes).orderBy(notes.writtenAt)).map(({ note }) => note),
}

/** A relay's transactions in another process: their commit wakes the worker, as a write to an outbox does. */
const notifyingTransactions = (transactions: Transactions<PoolClient>): Transactions<PoolClient> => ({
    transaction: work =>
        transactions.transaction(async tx => {
            const result = await work(tx)
            await tx.query("SELECT pg_notify($1, 'testing')", [OUTBOX_CHANNEL])
            return result
        }),
})

const postgresHarness = (): Harness<DrizzleTransaction, PoolClient> => {
    // The relay publishes to the handlers of the messaging built last, as subscriptions live in code.
    let subscribed: readonly Handler[] = []
    return {
        transactions: drizzleTransactions(pool),
        outbox: postgresOutbox(outbox),
        claims: postgresMessageClaims(claims),
        notes: postgresNotes,
        otherProcess: { transactions: drizzleTransactions(elsewhere), outbox: postgresOutbox(outbox) },
        relayTransactions: notifyingTransactions(poolTransactions(elsewhere)),
        outboxReader: postgresOutboxReader(outbox),
        publisher: { publish: (tx, envelopes) => jobsPublisher(subscribed).publish(tx, envelopes) },
        messaging: (
            handlers,
            { relay = true, retryLimit, deadLetters = async () => undefined, scheduledTasks = [] } = {},
        ) => {
            subscribed = handlers
            return postgresMessaging({
                database,
                outboxes: relay ? [postgresOutboxReader(outbox)] : [],
                handlers,
                retryLimit,
                deadLetters,
                scheduledTasks,
            })
        },
        // The waiting Firings are made due now, instead of waiting a minute for them.
        nextSlot: async () => {
            await db.execute(
                sql`UPDATE ${messagingJobs} SET due_at = clock_timestamp() WHERE slot IS NOT NULL AND state = 'waiting' AND due_at > clock_timestamp()`,
            )
            await notify()
        },
        eventually: async (observe, until) => {
            const deadline = Date.now() + 10_000
            for (;;) {
                const value = await observe()
                if (until(value)) {
                    return value
                }
                if (Date.now() > deadline) {
                    throw new Error(`Not settled after 10 s: ${JSON.stringify(value)}`)
                }
                await pause(20)
            }
        },
        reset: async () => {
            await db.execute(sql`TRUNCATE ${outbox}, ${claims}, ${notes}, ${messagingJobs}`)
        },
    }
}

messagingContract("Postgres", postgresHarness)
