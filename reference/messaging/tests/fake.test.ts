import { describe, expect, it } from "vitest"
import {
    type FakeMessaging,
    type FakeTransaction,
    fakeBus,
    fakeClock,
    fakeMessageClaims,
    fakeMessaging,
    fakeOutbox,
    fakeTransactions,
} from "../src/fake.ts"
import { defineScheduledTask } from "../src/index.ts"
import type { Harness, MessagingOptions, Notes } from "./contract/harness.ts"
import { messagingContract } from "./contract/messaging.contract.ts"

const fakeNotes = (): Notes<FakeTransaction> => {
    const notes = new Map<string, { revision?: number; note: string }>()
    let next = 0
    return {
        add: async (tx, note) => {
            tx.write({ apply: () => void notes.set(`note-${next++}`, { note }) })
        },
        keepNewest: async (tx, subject, revision, note) => {
            tx.write({
                apply: () => {
                    const held = notes.get(subject)?.revision
                    if (held === undefined || held < revision) {
                        notes.set(subject, { revision, note })
                    }
                },
            })
        },
        list: async () => [...notes.values()].map(({ note }) => note),
    }
}

const fakeHarness = (): Harness<FakeTransaction, FakeTransaction> => {
    const transactions = fakeTransactions()
    const outbox = fakeOutbox()
    const bus = fakeBus()
    const clock = fakeClock()
    const started: FakeMessaging[] = []
    const scheduled = new Set<string>()
    let slot = Date.UTC(2026, 0, 1)
    return {
        transactions,
        outbox,
        claims: fakeMessageClaims(),
        notes: fakeNotes(),
        otherProcess: { transactions: fakeTransactions(), outbox },
        relayTransactions: transactions,
        outboxReader: outbox,
        publisher: bus,
        messaging: (
            handlers,
            {
                relay = true,
                retryLimit,
                deadLetters = async () => undefined,
                scheduledTasks = [],
            }: MessagingOptions = {},
        ) => {
            const messaging = fakeMessaging({
                outboxes: relay ? [outbox] : [],
                bus,
                handlers,
                retryLimit,
                deadLetters,
                clock,
                scheduledTasks,
            })
            for (const { name } of scheduledTasks) {
                scheduled.add(name)
            }
            return {
                start: async () => {
                    await messaging.start()
                    started.push(messaging)
                },
                stop: async () => {
                    await messaging.stop()
                    started.splice(started.indexOf(messaging), 1)
                },
            }
        },
        nextSlot: async () => {
            slot += 60_000
            for (const name of scheduled) {
                clock.fire(name, new Date(slot))
            }
        },
        eventually: async (observe, until) => {
            const failures: unknown[] = []
            for (const messaging of started) {
                await messaging.drain().catch((error: unknown) => failures.push(error))
            }
            const value = await observe()
            if (!until(value)) {
                throw new AggregateError(failures, `Drained, yet not settled: ${JSON.stringify(value)}`)
            }
            return value
        },
        reset: async () => undefined,
    }
}

messagingContract("the fake", fakeHarness)

describe("the fake clock", () => {
    it("should run once a slot fired twice", async () => {
        // given
        const clock = fakeClock()
        const slots: Date[] = []
        const messaging = fakeMessaging({
            outboxes: [],
            bus: fakeBus(),
            handlers: [],
            deadLetters: async () => undefined,
            clock,
            scheduledTasks: [defineScheduledTask("testing.hourly", "0 * * * *", async slot => void slots.push(slot))],
        })
        await messaging.start()
        clock.fire("testing.hourly", new Date("2026-01-01T10:00:00Z"))

        clock.fire("testing.hourly", new Date("2026-01-01T10:00:00Z"))

        // when
        await messaging.drain()

        // then
        expect(slots).toEqual([new Date("2026-01-01T10:00:00Z")])
    })
})
