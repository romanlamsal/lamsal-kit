import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { type DrizzleTransaction, postgresMessageClaims } from "../../src/postgres/index.ts"
import { onOrderPlaced } from "./order-placed.ts"
import { createScheduleShipment, type Shipments } from "./service.ts"
import { shipments, shippingClaims } from "./tables.ts"

const postgresShipments: Shipments<DrizzleTransaction> = {
    add: async (tx, shipment) => {
        await tx.insert(shipments).values(shipment)
    },
}

/** System builder. */
export const shippingOnPostgres = (db: NodePgDatabase) => ({
    handlers: [
        onOrderPlaced(
            createScheduleShipment<DrizzleTransaction>({
                transactions: { transaction: work => db.transaction(work) },
                shipments: postgresShipments,
                claims: postgresMessageClaims(shippingClaims),
            }),
        ),
    ],
})
