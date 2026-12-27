import { describe, expect, it } from "vitest"
import { isSlot, slotAfter } from "../src/cron.ts"

describe("slotAfter", () => {
    it.each([
        ["the next minute", "* * * * *", "UTC", "2026-01-01T10:00:30Z", "2026-01-01T10:01:00.000Z"],
        [
            "the next minute, past one that is a Slot",
            "* * * * *",
            "UTC",
            "2026-01-01T10:00:00Z",
            "2026-01-01T10:01:00.000Z",
        ],
        ["03:00 in Berlin, winter", "0 3 * * *", "Europe/Berlin", "2026-01-10T12:00:00Z", "2026-01-11T02:00:00.000Z"],
        ["03:00 in Berlin, summer", "0 3 * * *", "Europe/Berlin", "2026-07-10T12:00:00Z", "2026-07-11T01:00:00.000Z"],
        [
            "03:00 in Berlin, the night summer time begins",
            "0 3 * * *",
            "Europe/Berlin",
            "2026-03-28T12:00:00Z",
            "2026-03-29T01:00:00.000Z",
        ],
        [
            "03:00 in Berlin, the night summer time ends",
            "0 3 * * *",
            "Europe/Berlin",
            "2026-10-24T12:00:00Z",
            "2026-10-25T02:00:00.000Z",
        ],
    ] as const)("should answer %s", (_, cron, timeZone, after, expected) => {
        // when
        const slot = slotAfter({ cron, timeZone }, new Date(after))

        // then
        expect(slot.toISOString()).toBe(expected)
    })
})

describe("isSlot", () => {
    it.each([
        ["an occurrence of the cron", "0 3 * * *", "Europe/Berlin", "2026-01-11T02:00:00Z", true],
        ["a moment between occurrences", "0 3 * * *", "Europe/Berlin", "2026-01-11T03:00:00Z", false],
        ["an occurrence read in another time zone", "0 3 * * *", "UTC", "2026-01-11T02:00:00Z", false],
    ] as const)("should tell %s", (_, cron, timeZone, moment, expected) => {
        // when
        const answer = isSlot({ cron, timeZone }, new Date(moment))

        // then
        expect(answer).toBe(expected)
    })
})
