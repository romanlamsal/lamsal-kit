import { integer, uuid } from "drizzle-orm/pg-core"
import { outboxTable } from "../../src/postgres/index.ts"
import { schema } from "../../src/postgres/names.ts"

export const orders = schema.table("ordering_orders", {
    id: uuid("id").primaryKey(),
    quantity: integer("quantity").notNull(),
})

export const orderingOutbox = outboxTable("ordering")
