import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTimer } from "../../src/postgres/timer.ts"

const DAY_MS = 24 * 60 * 60 * 1_000

describe("the timer", () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) })
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it.each([
        ["a second away", 1_000],
        ["further away than setTimeout can hold", 40 * DAY_MS],
    ])("should fire at a moment %s, not before", async (_, away) => {
        // given
        const fired: number[] = []
        const timer = createTimer(() => void fired.push(Date.now()))
        const moment = Date.now() + away

        // when
        timer.set(new Date(moment))
        await vi.advanceTimersByTimeAsync(away - 1)
        const early = [...fired]
        await vi.advanceTimersByTimeAsync(1)

        // then
        expect([early, fired]).toEqual([[], [moment]])
    })
})
