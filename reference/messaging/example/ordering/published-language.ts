import { z } from "zod"
import { defineMessage } from "../../src/index.ts"

/** Event: an order was placed. Its subject is the order's id. */
export const OrderPlaced = defineMessage("ordering:order-placed", z.object({ quantity: z.int().positive() }))
