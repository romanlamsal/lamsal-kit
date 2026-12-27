import { drizzle } from "drizzle-orm/node-postgres"
import { Client, Pool } from "pg"
import { afterAll, afterEach, inject } from "vitest"
import { z } from "zod"
import { defineHandler, defineMessage, type Messaging } from "../../src/index.ts"
import { OUTBOX_CHANNEL, postgresMessaging, postgresOutbox, postgresOutboxReader } from "../../src/postgres/index.ts"
import { outbox } from "./tables.ts"

/** This test file's own copy of the migrated database. */
const copyOfDatabase = async () => {
    const uri = new URL(inject("databaseUri"))
    const template = uri.pathname.slice(1)
    const name = `test_${crypto.randomUUID().replaceAll("-", "")}`
    uri.pathname = "/postgres"
    const client = new Client({ connectionString: uri.toString() })
    await client.connect()
    await client.query(`CREATE DATABASE ${name} TEMPLATE ${template}`)
    await client.end()
    uri.pathname = `/${name}`
    return uri.toString()
}

export const database = { connectionString: await copyOfDatabase() }
export const pool = new Pool({ ...database, max: 8 })
export const db = drizzle({ client: pool })

const running: Messaging[] = []

/** `postgresMessaging` on the test system's outbox, stopped after the test. */
export const messagingOf = (options: Partial<Parameters<typeof postgresMessaging>[0]> = {}) => {
    const messaging = postgresMessaging({
        database,
        outboxes: [postgresOutboxReader(outbox)],
        handlers: [],
        deadLetters: async () => undefined,
        ...options,
    })
    running.push(messaging)
    return messaging
}

export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Whether `holds` came true within `withinMs`. */
export const within = async (withinMs: number, holds: () => boolean) => {
    const deadline = Date.now() + withinMs
    while (!holds() && Date.now() < deadline) {
        await pause(20)
    }
    return holds()
}

const Noted = defineMessage("testing:noted", z.object({ note: z.string() }))

/** Commits a message to the test system's outbox, as a use case does. */
export const commit = (note: string) =>
    db.transaction(tx => postgresOutbox(outbox).write(tx, [Noted.create({ subject: note, payload: { note } })]))

/** A handler recording each note it is handed, once `before` returned. */
export const recording = (before: () => Promise<void> = async () => undefined) => {
    const notes: string[] = []
    const handler = defineHandler(Noted, "testing.recording", async ({ payload }) => {
        await before()
        notes.push(payload.note)
    })
    return { handler, notes }
}

/** Wakes messaging, as a write to an outbox does. */
export const notify = () => pool.query("SELECT pg_notify($1, 'testing')", [OUTBOX_CHANNEL])

afterEach(async () => {
    await Promise.all(running.splice(0).map(messaging => messaging.stop()))
})

afterAll(async () => {
    await pool.end()
})
