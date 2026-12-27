import type { Outbox, Transactions } from "../../src/index.ts"
import { type Order, placeOrder } from "./domain.ts"
import { OrderPlaced } from "./published-language.ts"

/** Driving port. The caller brings the order's id, so that a repeat of its call places nothing twice. */
export type PlaceOrder = (order: { id: string; quantity: number }) => Promise<void>

/** Repository port. */
export type Orders<Tx> = {
    find: (tx: Tx, id: string) => Promise<Order | undefined>
    add: (tx: Tx, order: Order) => Promise<void>
}

export const createPlaceOrder =
    <Tx>({
        transactions,
        orders,
        outbox,
    }: {
        transactions: Transactions<Tx>
        orders: Orders<Tx>
        outbox: Outbox<Tx>
    }): PlaceOrder =>
    ({ id, quantity }) =>
        transactions.transaction(async tx => {
            if (await orders.find(tx, id)) {
                return
            }
            const order = placeOrder(id, quantity)
            await orders.add(tx, order)
            // In the order's transaction: told if and only if it is placed.
            await outbox.write(tx, [OrderPlaced.create({ subject: id, payload: { quantity: order.quantity } })])
        })
