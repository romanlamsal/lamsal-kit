import { describe, expect, it } from "vitest"
import { z } from "zod"
import { defineMessage, derivedMessageId, Envelope } from "../src/message.ts"

const Noted = defineMessage("testing:noted", z.object({ note: z.string() }))

describe("defineMessage", () => {
    it.each([
        ["another type", { type: "testing:other", payload: { note: "x" } }],
        ["a payload its schema refuses", { type: "testing:noted", payload: { note: 1 } }],
        ["a type not <system>:<event>", { type: "noted", payload: { note: "x" } }],
        ["no subject", { type: "testing:noted", payload: { note: "x" }, subject: "" }],
    ] as const)("should refuse to parse %s", (_, fields) => {
        // given
        const envelope = { id: crypto.randomUUID(), subject: "s", ...fields }

        // when
        const parse = () => Noted.parse(envelope)

        // then
        expect(parse).toThrow()
    })

    it.each([
        ["with a revision", { revision: 3 }, { revision: 3 }],
        ["without one", {}, {}],
    ] as const)("should parse what it created %s", (_, revision, expected) => {
        // given
        const id = "6f1f0e7e-3f4b-4d6c-9a43-6bd1f2f9a7c1"

        // when
        const message = Noted.create({ id, subject: "s", payload: { note: "n" }, ...revision })

        // then
        expect(Noted.parse(JSON.parse(JSON.stringify(message)))).toEqual({
            id,
            type: "testing:noted",
            subject: "s",
            payload: { note: "n" },
            ...expected,
        })
    })

    it("should give each message it creates an id of its own", () => {
        // given
        const create = () => Noted.create({ subject: "s", payload: { note: "n" } })

        // when
        const ids = new Set([create().id, create().id])

        // then
        expect(ids.size).toBe(2)
    })

    it.each([
        ["v2 beside the old", "testing:noted:v2"],
        ["a hyphenated event", "testing:note-taken"],
        ["v10 beside the old", "testing:noted:v10"],
    ] as const)("should accept a type of %s", (_, type) => {
        // given
        const definition = defineMessage(type, z.object({}))

        // when
        const message = definition.create({ subject: "s", payload: {} })

        // then
        expect(message.type).toBe(type)
    })
})

describe("derivedMessageId", () => {
    it.each([
        { case: "the same names", names: ["slot", "item"], others: ["slot", "item"], same: true },
        { case: "another item", names: ["slot", "item"], others: ["slot", "other"], same: false },
        { case: "the names joined otherwise", names: ["a b", "c"], others: ["a", "b c"], same: false },
    ] as const)("should derive ids for $case that are the same: $same", async ({ names, others, same }) => {
        // given
        const id = await derivedMessageId(...names)

        // when
        const other = await derivedMessageId(...others)

        // then
        expect(id === other).toBe(same)
    })

    it("should derive an id an envelope takes", async () => {
        // given
        const names = ["2026-12-07T11:00:00.000Z", "print-order-1"]

        // when
        const id = await derivedMessageId(...names)

        // then
        expect(Envelope.shape.id.safeParse(id).success).toBe(true)
    })
})
