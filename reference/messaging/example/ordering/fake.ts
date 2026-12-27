import { type FakeTransaction, fakeOutbox, fakeTransactions } from "../../src/fake.ts"
import type { Order } from "./domain.ts"
import { createPlaceOrder, type Orders } from "./service.ts"

const fakeOrders = (): Orders<FakeTransaction> => {
    const kept = new Map<string, Order>()
    return {
        find: async (_, id) => kept.get(id),
        add: async (tx, order) => {
            tx.write({
                check: () => {
                    if (kept.has(order.id)) {
                        throw new Error(`Order ${order.id} exists already`)
                    }
                },
                apply: () => void kept.set(order.id, order),
            })
        },
    }
}

/** The system on fakes, for tests. */
export const orderingOnFakes = () => {
    const outbox = fakeOutbox("ordering_outbox")
    return {
        placeOrder: createPlaceOrder({ transactions: fakeTransactions(), orders: fakeOrders(), outbox }),
        outboxReader: outbox,
    }
}
