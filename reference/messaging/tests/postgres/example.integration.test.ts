import { eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assemble } from "../../example/assembly.ts"
import { shipments } from "../../example/shipping/tables.ts"
import { database, db, pause } from "./support.ts"

describe("the example on Postgres", () => {
    let app: ReturnType<typeof assemble>

    beforeEach(() => {
        app = assemble(database.connectionString)
    })

    afterEach(async () => {
        await app.stop()
    })

    it("should schedule one shipment for an order placed twice", async () => {
        // given
        await app.start()
        const id = crypto.randomUUID()

        // when
        await app.placeOrder({ id, quantity: 12 })
        await app.placeOrder({ id, quantity: 12 })

        // then
        await pause(1_000)
        expect(await db.select().from(shipments).where(eq(shipments.orderId, id))).toEqual([
            { orderId: id, parcels: 2 },
        ])
    })
})
