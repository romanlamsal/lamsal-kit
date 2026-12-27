// The tables, for the migrations drizzle-kit generates: messaging's own jobs, and the outbox and claims each system
// declares under its own prefix.
import { sql } from "drizzle-orm"
import {
    check,
    getTableConfig,
    index,
    integer,
    jsonb,
    type PgTable,
    text,
    timestamp,
    unique,
    uuid,
} from "drizzle-orm/pg-core"
import { JOBS, OUTBOX_CHANNEL, OUTBOX_WRITTEN_FUNCTION, schema } from "./names.ts"

const moment = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })

/** `<system>_outbox`: the messages a system's use cases wrote. */
export const outboxTable = <System extends string>(system: System) =>
    schema.table(
        `${system}_outbox`,
        {
            id: uuid("id").primaryKey(),
            type: text("type").notNull(),
            subject: text("subject").notNull(),
            revision: integer("revision"),
            payload: jsonb("payload").notNull(),
            writtenAt: moment("written_at").notNull().default(sql`clock_timestamp()`),
            // A mark per message, not a cursor over `written_at`: a message committed late would lie behind the cursor.
            relayedAt: moment("relayed_at"),
        },
        table => [
            index(`${system}_outbox_unrelayed`).on(table.writtenAt, table.id).where(sql`${table.relayedAt} IS NULL`),
        ],
    )

export type OutboxTable = ReturnType<typeof outboxTable>

/** `<system>_message_claims`: the ids of the messages a system's use cases acted on. */
export const messageClaimsTable = <System extends string>(system: System) =>
    schema.table(`${system}_message_claims`, {
        messageId: uuid("message_id").primaryKey(),
        claimedAt: moment("claimed_at").notNull().defaultNow(),
    })

export type MessageClaimsTable = ReturnType<typeof messageClaimsTable>

const JOB_STATES = ["waiting", "processing", "done", "dead"] as const

/**
 * One message for one handler, or one Firing for its Slot. A job holds the whole message, so it outlives its outbox row.
 * Unique per queue and message, or queue and Slot: a repeated insert `ON CONFLICT DO NOTHING` changes nothing.
 *
 * A dead letter is a job too, on a queue of its own: its `message_id` is the dead job's `id`, its `message` the
 * `DeadLetter`.
 */
export const messagingJobs = schema.table(
    JOBS,
    {
        id: uuid("id").primaryKey().defaultRandom(),
        /** The handler's queue, or the scheduled task's name. */
        queue: text("queue").notNull(),
        messageId: uuid("message_id"),
        message: jsonb("message"),
        slot: moment("slot"),
        state: text("state", { enum: JOB_STATES }).notNull().default("waiting"),
        /** Attempts begun; the one settling a job must still be its latest. */
        attempts: integer("attempts").notNull().default(0),
        /** When a waiting job may be claimed. */
        dueAt: moment("due_at").notNull().default(sql`clock_timestamp()`),
        /** When the current attempt of a processing job counts as failed. */
        timeoutAt: moment("timeout_at"),
        finishedAt: moment("finished_at"),
        createdAt: moment("created_at").notNull().default(sql`clock_timestamp()`),
    },
    table => [
        unique("messaging_jobs_message").on(table.queue, table.messageId),
        unique("messaging_jobs_firing").on(table.queue, table.slot),
        check(
            "messaging_jobs_message_or_firing",
            sql`("message_id" IS NOT NULL AND "message" IS NOT NULL AND "slot" IS NULL) OR ("message_id" IS NULL AND "message" IS NULL AND "slot" IS NOT NULL)`,
        ),
        check("messaging_jobs_state", sql.raw(`"state" IN (${JOB_STATES.map(state => `'${state}'`).join(", ")})`)),
        index("messaging_jobs_due").on(table.dueAt).where(sql`${table.state} = 'waiting'`),
        index("messaging_jobs_queue_due").on(table.queue, table.dueAt).where(sql`${table.state} = 'waiting'`),
        index("messaging_jobs_timeout").on(table.timeoutAt).where(sql`${table.state} = 'processing'`),
        index("messaging_jobs_finished").on(table.finishedAt).where(sql`${table.state} IN ('done', 'dead')`),
    ],
)

/**
 * What drizzle-kit does not generate, for a custom migration: the function every outbox's trigger calls. It notifies
 * that something was written, never what: a payload holds at most 8000 bytes and is lost while nobody listens.
 * `NOTIFY` is sent on commit only and needs no privilege.
 */
export const OUTBOX_WRITTEN_FUNCTION_SQL = `
CREATE FUNCTION ${OUTBOX_WRITTEN_FUNCTION}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('${OUTBOX_CHANNEL}', TG_TABLE_NAME);
    RETURN NULL;
END
$$;`

/** The trigger each outbox needs, for a custom migration that runs after the function's. */
export const outboxWrittenTriggerSql = (outbox: PgTable): string => {
    const { schema: outboxSchema = "public", name } = getTableConfig(outbox)
    return `
CREATE TRIGGER "${name}_written" AFTER INSERT ON "${outboxSchema}"."${name}"
FOR EACH STATEMENT EXECUTE FUNCTION ${OUTBOX_WRITTEN_FUNCTION}();`
}
