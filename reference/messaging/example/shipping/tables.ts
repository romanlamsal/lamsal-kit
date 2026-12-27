import { integer, uuid } from "drizzle-orm/pg-core"
import { messageClaimsTable } from "../../src/postgres/index.ts"
import { schema } from "../../src/postgres/names.ts"

export const shipments = schema.table("shipping_shipments", {
    orderId: uuid("order_id").primaryKey(),
    parcels: integer("parcels").notNull(),
})

export const shippingClaims = messageClaimsTable("shipping")
