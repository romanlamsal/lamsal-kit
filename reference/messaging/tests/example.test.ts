import { describe, expect, it } from "vitest"
import { orderingOnFakes } from "../example/ordering/fake.ts"
import { shippingOnFakes } from "../example/shipping/fake.ts"
import { fakeBus, fakeMessaging } from "../src/fake.ts"

describe("the example on fakes", () => {
    it("should schedule one shipment for an order placed twice", async () => {
        // given
        const ordering = orderingOnFakes()
        const shipping = shippingOnFakes()
        const messaging = fakeMessaging({
            outboxes: [ordering.outboxReader],
            bus: fakeBus(),
            handlers: shipping.handlers,
            deadLetters: async () => undefined,
        })
        await messaging.start()
        const id = crypto.randomUUID()
        await ordering.placeOrder({ id, quantity: 12 })
        await ordering.placeOrder({ id, quantity: 12 })

        // when
        await messaging.drain()

        // then
        expect(shipping.shipments).toEqual([{ orderId: id, parcels: 2 }])
    })
})
