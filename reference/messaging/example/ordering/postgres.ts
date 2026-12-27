import { eq } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { type DrizzleTransaction, postgresOutbox, postgresOutboxReader } from "../../src/postgres/index.ts"
import { createPlaceOrder, type Orders } from "./service.ts"
import { orderingOutbox, orders } from "./tables.ts"

const postgresOrders: Orders<DrizzleTransaction> = {
    find: async (tx, id) => (await tx.select().from(orders).where(eq(orders.id, id)))[0],
    add: async (tx, order) => {
        await tx.insert(orders).values(order)
    },
}

/** System builder. */
export const orderingOnPostgres = (db: NodePgDatabase) => ({
    placeOrder: createPlaceOrder<DrizzleTransaction>({
        transactions: { transaction: work => db.transaction(work) },
        orders: postgresOrders,
        outbox: postgresOutbox(orderingOutbox),
    }),
    /** For the relay. */
    outboxReader: postgresOutboxReader(orderingOutbox),
})
