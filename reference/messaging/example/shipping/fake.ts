import { fakeMessageClaims, fakeTransactions } from "../../src/fake.ts"
import type { Shipment } from "./domain.ts"
import { onOrderPlaced } from "./order-placed.ts"
import { createScheduleShipment } from "./service.ts"

/** The system on fakes, for tests; `shipments` holds what it scheduled. */
export const shippingOnFakes = () => {
    const shipments: Shipment[] = []
    const scheduleShipment = createScheduleShipment({
        transactions: fakeTransactions(),
        shipments: { add: async (tx, shipment) => tx.write({ apply: () => void shipments.push(shipment) }) },
        claims: fakeMessageClaims(),
    })
    return { handlers: [onOrderPlaced(scheduleShipment)], shipments }
}
