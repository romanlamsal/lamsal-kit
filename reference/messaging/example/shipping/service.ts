import type { MessageClaims, Transactions } from "../../src/index.ts"
import { type Shipment, scheduleShipment } from "./domain.ts"

/** Driving port, acting for a message: its id tells a repeat. */
export type ScheduleShipment = (request: { messageId: string; orderId: string; pieces: number }) => Promise<void>

/** Repository port. */
export type Shipments<Tx> = {
    add: (tx: Tx, shipment: Shipment) => Promise<void>
}

export const createScheduleShipment =
    <Tx>({
        transactions,
        shipments,
        claims,
    }: {
        transactions: Transactions<Tx>
        shipments: Shipments<Tx>
        claims: MessageClaims<Tx>
    }): ScheduleShipment =>
    ({ messageId, orderId, pieces }) =>
        transactions.transaction(async tx => {
            // In the shipment's transaction: a delivery repeated after the commit finds the claim, one after a rollback
            // does not.
            if (await claims.claim(tx, messageId)) {
                await shipments.add(tx, scheduleShipment(orderId, pieces))
            }
        })
