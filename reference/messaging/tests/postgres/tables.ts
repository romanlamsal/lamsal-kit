// The tables of the test system the contract runs on.
import { sql } from "drizzle-orm"
import { integer, text, timestamp } from "drizzle-orm/pg-core"
import { messageClaimsTable, outboxTable } from "../../src/postgres/index.ts"
import { schema } from "../../src/postgres/names.ts"

export const outbox = outboxTable("testing")
export const claims = messageClaimsTable("testing")
export const notes = schema.table("testing_notes", {
    key: text("key").primaryKey(),
    revision: integer("revision"),
    note: text("note").notNull(),
    writtenAt: timestamp("written_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
})
