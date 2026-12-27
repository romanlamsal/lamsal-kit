// Every name messaging takes in the database, in one place to adapt. Notifications and advisory locks reach the whole
// database, not one schema: two projects sharing a database each need a channel and a lock of their own.
import { pgSchema } from "drizzle-orm/pg-core"

const SCHEMA = "app"

/** The schema of messaging's table and of the systems' outboxes and claims. */
export const schema = pgSchema(SCHEMA)

export const JOBS = "messaging_jobs"

/** The jobs table and the trigger's function, as raw SQL names them. */
export const JOBS_TABLE = `"${SCHEMA}"."${JOBS}"`
export const OUTBOX_WRITTEN_FUNCTION = `"${SCHEMA}"."messaging_outbox_written"`

/** What each outbox's trigger notifies on. */
export const OUTBOX_CHANNEL = `${SCHEMA}_messaging_outbox_written`

export const CLOCK_LOCK = `${SCHEMA}.messaging_clock`
