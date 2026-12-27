import { defineHandler, type Handler } from "../../src/index.ts"
import { OrderPlaced } from "../ordering/published-language.ts"
import type { ScheduleShipment } from "./service.ts"

/** Handler: translates ordering's event into shipping's terms and makes one acting call. */
export const onOrderPlaced = (scheduleShipment: ScheduleShipment): Handler =>
    defineHandler(
        OrderPlaced,
        "shipping.order-placed",
        ({ id, subject, payload }) => scheduleShipment({ messageId: id, orderId: subject, pieces: payload.quantity }),
        // Waits on nothing but its own database.
        { timeoutSeconds: 60 },
    )
