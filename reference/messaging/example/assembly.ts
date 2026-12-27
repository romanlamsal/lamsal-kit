import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import { postgresMessaging } from "../src/postgres/index.ts"
import { orderingOnPostgres } from "./ordering/postgres.ts"
import { shippingOnPostgres } from "./shipping/postgres.ts"

/** Hands the relay every system's outbox reader and the bus every system's handlers. */
export const assemble = (connectionString: string) => {
    const pool = new Pool({ connectionString })
    const db = drizzle({ client: pool })
    const ordering = orderingOnPostgres(db)
    const shipping = shippingOnPostgres(db)
    const messaging = postgresMessaging({
        database: { connectionString },
        outboxes: [ordering.outboxReader],
        handlers: shipping.handlers,
        deadLetters: async deadLetter => console.error("Out of retries", deadLetter),
    })
    return {
        placeOrder: ordering.placeOrder,
        start: messaging.start,
        stop: async () => {
            // First: its handlers use the pool.
            await messaging.stop()
            await pool.end()
        },
    }
}
