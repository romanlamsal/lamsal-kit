import { describe, expect, it } from "vitest"
import { z } from "zod"
import { assertOwnQueues, defineHandler } from "../src/handler.ts"
import { defineMessage } from "../src/message.ts"
import { defineScheduledTask } from "../src/scheduled-task.ts"

const Noted = defineMessage("testing:noted", z.object({ note: z.string() }))

describe("defineHandler", () => {
    it.each([
        ["a space", "testing noting"],
        ["a colon", "testing:noting"],
        ["nothing", ""],
    ] as const)("should refuse a queue named with %s", (_, queue) => {
        // given
        const handle = async () => undefined

        // when
        const define = () => defineHandler(Noted, queue, handle)

        // then
        expect(define).toThrow()
    })

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("should refuse a timeout of %s seconds", timeoutSeconds => {
        // given
        const handle = async () => undefined

        // when
        const define = () => defineHandler(Noted, "testing.noting", handle, { timeoutSeconds })

        // then
        expect(define).toThrow()
    })

    it("should hand its handle the message parsed", async () => {
        // given
        const handled: unknown[] = []
        const handler = defineHandler(Noted, "testing.noting", async message => void handled.push(message.payload))

        // when
        await handler.handle(Noted.create({ subject: "s", payload: { note: "n" } }))

        // then
        expect(handled).toEqual([{ note: "n" }])
    })
})

describe("defineScheduledTask", () => {
    it.each([
        ["a cron that cannot be read", "every day", "UTC"],
        ["a time zone that does not exist", "0 3 * * *", "Europe/Atlantis"],
    ] as const)("should refuse %s", (_, cron, timeZone) => {
        // given
        const run = async () => undefined

        // when
        const define = () => defineScheduledTask("testing.nightly", cron, run, { timeZone })

        // then
        expect(define).toThrow()
    })
})

describe("assertOwnQueues", () => {
    it("should refuse a handler and a scheduled task on one queue", () => {
        // given
        const handler = defineHandler(Noted, "testing.shared", async () => undefined)
        const task = defineScheduledTask("testing.shared", "0 3 * * *", async () => undefined)

        // when
        const check = () => assertOwnQueues([handler], [task])

        // then
        expect(check).toThrow("testing.shared")
    })
})
