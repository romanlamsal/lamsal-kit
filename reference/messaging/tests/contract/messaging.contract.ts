// The contract of messaging's ports, run on the fakes and on Postgres: what a test on the fakes may rely on.
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { z } from "zod"
import {
    type DeadLetter,
    defineHandler,
    defineMessage,
    defineScheduledTask,
    type Envelope,
    type Handler,
    type Messaging,
} from "../../src/index.ts"
import type { Harness, MessagingOptions } from "./harness.ts"

const Noted = defineMessage("testing:noted", z.object({ note: z.string() }))

const noted = (note: string, revision?: number) =>
    Noted.create({ subject: `subject-${note}`, payload: { note }, ...(revision === undefined ? {} : { revision }) })

type Fault = "none" | "use case fails first" | "crash after commit first" | "use case always fails"

/** A handler of the test system, counting its attempts and its acknowledged deliveries. */
const noting = <Tx>(
    harness: Pick<Harness<Tx, unknown>, "transactions" | "claims" | "notes">,
    { fault = "none", claim = true, queue = "testing.noting" }: { fault?: Fault; claim?: boolean; queue?: string } = {},
) => {
    const counts = { attempts: 0, acknowledged: 0 }
    const handler: Handler = defineHandler(Noted, queue, async message => {
        counts.attempts++
        const first = counts.attempts === 1
        await harness.transactions.transaction(async tx => {
            if (claim && !(await harness.claims.claim(tx, message.id))) {
                return
            }
            if (message.revision === undefined) {
                await harness.notes.add(tx, message.payload.note)
            } else {
                await harness.notes.keepNewest(tx, message.subject, message.revision, message.payload.note)
            }
            if ((fault === "use case fails first" && first) || fault === "use case always fails") {
                throw new Error("the use case failed")
            }
        })
        if (fault === "crash after commit first" && first) {
            throw new Error("crashed before acknowledging")
        }
        counts.acknowledged++
    })
    return { handler, counts }
}

/** Short, so that a test waits for it; a handler's timeout is stated in seconds. */
const TIMEOUT_SECONDS = 0.5

/** Attempts that hang until the test ends: released then, so that their process can stop. */
const hanging: (() => void)[] = []

/** Until the test ends: as a handler that hangs, past any timeout. */
const hang = () => new Promise<void>(resolve => hanging.push(resolve))

/** A handler of the test system, timing out after `TIMEOUT_SECONDS`, whose first attempt hangs; the others note. */
const hangingFirst = <Tx>(harness: Pick<Harness<Tx, unknown>, "transactions" | "notes">) => {
    const counts = { attempts: 0 }
    const handler: Handler = defineHandler(
        Noted,
        "testing.hanging",
        async message => {
            counts.attempts++
            if (counts.attempts === 1) {
                await hang()
                return
            }
            await harness.transactions.transaction(tx => harness.notes.add(tx, message.payload.note))
        },
        { timeoutSeconds: TIMEOUT_SECONDS },
    )
    return { handler, counts }
}

/**
 * A scheduled task firing every minute, recording the Slot of each call; one failing first fails each Slot's first call,
 * one always failing every call.
 */
const ticking = ({ fail = "never" }: { fail?: "never" | "first" | "always" } = {}) => {
    const calls: string[] = []
    const task = defineScheduledTask("testing.ticking", "* * * * *", async slot => {
        const key = slot.toISOString()
        calls.push(key)
        if (fail === "always" || (fail === "first" && calls.filter(call => call === key).length === 1)) {
            throw new Error("the scheduled task failed")
        }
    })
    return { task, calls }
}

export const messagingContract = <Tx, RelayTx>(implementation: string, harness: () => Harness<Tx, RelayTx>) => {
    let h: Harness<Tx, RelayTx>
    const running: Messaging[] = []

    const run = async (handlers: readonly Handler[], options?: MessagingOptions) => {
        const messaging = h.messaging(handlers, options)
        running.push(messaging)
        await messaging.start()
        return messaging
    }

    const commit = (...envelopes: Envelope[]) =>
        h.transactions.transaction(tx => h.outbox.write(tx, envelopes)).then(() => envelopes)

    const notesOnce = (until: (notes: string[]) => boolean) => h.eventually(() => h.notes.list(), until)

    beforeEach(async () => {
        h = harness()
        await h.reset()
    })

    afterEach(async () => {
        for (const release of hanging.splice(0)) {
            release()
        }
        await Promise.all(running.splice(0).map(messaging => messaging.stop()))
    })

    describe(`messaging on ${implementation}`, () => {
        it("should deliver a message after its use case committed", async () => {
            // given
            await run([noting(h).handler])

            // when
            await commit(noted("delivered"))

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["delivered"])
        })

        it("should deliver nothing of a use case that rolled back", async () => {
            // given
            await run([noting(h).handler])
            await h.transactions
                .transaction(async tx => {
                    await h.outbox.write(tx, [noted("rolled back")])
                    throw new Error("the use case failed")
                })
                .catch(() => undefined)

            // when
            await commit(noted("committed"))

            // then
            expect(await notesOnce(notes => notes.includes("committed"))).toEqual(["committed"])
        })

        it("should ignore a repeat by its message id", async () => {
            // given
            const { handler, counts } = noting(h, { fault: "crash after commit first" })
            await run([handler])

            // when
            await commit(noted("once"))

            // then
            await h.eventually(
                async () => counts.acknowledged,
                acknowledged => acknowledged > 0,
            )
            expect(await h.notes.list()).toEqual(["once"])
        })

        it("should deliver again a message whose handler's use case failed", async () => {
            // given
            await run([noting(h, { fault: "use case fails first" }).handler])

            // when
            await commit(noted("retried"))

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["retried"])
        })

        it("should redeliver safely to a handler that claims nothing and is idempotent by its own records", async () => {
            // given
            const { handler, counts } = noting(h, { fault: "crash after commit first", claim: false })
            await run([handler])

            // when
            await commit(noted("newest", 2))

            // then
            await h.eventually(
                async () => counts.acknowledged,
                acknowledged => acknowledged > 0,
            )
            expect(await h.notes.list()).toEqual(["newest"])
        })

        it("should deliver what was written while no process ran", async () => {
            // given
            await commit(noted("waited"))

            // when
            await run([noting(h).handler])

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["waited"])
        })

        it("should deliver after a process restart what the stopped process left unacknowledged", async () => {
            // given
            const failing = noting(h, { fault: "use case always fails" })
            const stopped = await run([failing.handler])
            await commit(noted("restarted"))
            await h.eventually(
                async () => failing.counts.attempts,
                attempts => attempts > 0,
            )
            await stopped.stop()

            // when
            await run([noting(h).handler])

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["restarted"])
        })

        it("should pick up what another process wrote to the outbox", async () => {
            // given
            await run([noting(h).handler])

            // when
            await h.otherProcess.transactions.transaction(tx => h.otherProcess.outbox.write(tx, [noted("elsewhere")]))

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["elsewhere"])
        })

        it("should hand a message to its handler within about 1 s of its commit", async () => {
            // given
            await run([noting(h).handler])
            await new Promise(resolve => setTimeout(resolve, 50))

            // when
            const committed = Date.now()
            await commit(noted("soon"))

            // then
            await notesOnce(notes => notes.length > 0)
            expect(Date.now() - committed).toBeLessThan(1_200)
        })

        it("should deliver a message to each handler subscribed, repeating only the one that failed", async () => {
            // given
            const steady = noting(h, { claim: false })
            const failing = noting(h, { claim: false, queue: "testing.failing", fault: "use case fails first" })
            await run([steady.handler, failing.handler])

            // when
            await commit(noted("both"))

            // then
            expect(await notesOnce(notes => notes.length > 1)).toEqual(["both", "both"])
            expect([steady.counts.attempts, failing.counts.attempts]).toEqual([1, 2])
        })

        it("should hand one handler one message at a time", async () => {
            // given
            let active = 0
            let mostActive = 0
            const one = defineHandler(Noted, "testing.one", async message => {
                active++
                mostActive = Math.max(mostActive, active)
                await new Promise(resolve => setTimeout(resolve, 50))
                await h.transactions.transaction(tx => h.notes.add(tx, message.payload.note))
                active--
            })
            await run([one])

            // when
            await commit(noted("first"), noted("second"), noted("third"))

            // then
            expect(await notesOnce(notes => notes.length > 2)).toHaveLength(3)
            expect(mostActive).toBe(1)
        })

        it("should deliver to other handlers while a slow one has not returned", async () => {
            // given
            let release = () => undefined as void
            const released = new Promise<void>(resolve => {
                release = resolve
            })
            const slow = defineHandler(Noted, "testing.slow", () => released)
            const quick = defineHandler(Noted, "testing.quick", async message => {
                await h.transactions.transaction(tx => h.notes.add(tx, message.payload.note))
                if (message.payload.note === "second") {
                    release()
                }
            })
            await run([slow, quick])

            // when
            await commit(noted("first"))
            await commit(noted("second"))

            // then
            expect(await notesOnce(notes => notes.length > 1)).toEqual(["first", "second"])
        })

        it("should deliver again a message whose handler's attempt timed out", async () => {
            // given
            const { handler } = hangingFirst(h)
            await run([handler])

            // when
            await commit(noted("timed out"))

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["timed out"])
        })

        it("should let no attempt that timed out settle a message another attempt began on since", async () => {
            // given
            const attempts: string[] = []
            let releaseFirst = () => undefined as void
            const handler = defineHandler(
                Noted,
                "testing.late",
                async message => {
                    attempts.push(`attempt ${attempts.length + 1}`)
                    if (attempts.length === 1) {
                        // Returns, late, once the second attempt began: as if it succeeded.
                        await new Promise<void>(resolve => {
                            releaseFirst = resolve
                        })
                        return
                    }
                    if (attempts.length === 2) {
                        releaseFirst()
                        await new Promise(resolve => setTimeout(resolve, 200))
                        throw new Error("the second attempt failed")
                    }
                    await h.transactions.transaction(tx => h.notes.add(tx, message.payload.note))
                },
                { timeoutSeconds: TIMEOUT_SECONDS },
            )
            await run([handler])

            // when
            await commit(noted("late"))

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["late"])
            expect(attempts).toEqual(["attempt 1", "attempt 2", "attempt 3"])
        })

        it("should deliver after its timeout what a stopped process left in the middle of an attempt", async () => {
            // given
            let attempted = false
            const stopped = h.messaging([
                defineHandler(
                    Noted,
                    "testing.crashed",
                    async () => {
                        attempted = true
                        await hang()
                    },
                    { timeoutSeconds: TIMEOUT_SECONDS },
                ),
            ])
            await stopped.start()
            await commit(noted("crashed"))
            await h.eventually(
                async () => attempted,
                done => done,
            )
            // Its attempt hangs: it stops claiming, and never settles it.
            void stopped.stop()

            // when
            const restarted = noting(h, { queue: "testing.crashed" })
            await run([restarted.handler])

            // then
            expect(await notesOnce(notes => notes.length > 0)).toEqual(["crashed"])
        })

        it("should hand a message whose handler ran out of retries to the dead-letter handler", async () => {
            // given
            const deadLetters: DeadLetter[] = []
            await run([noting(h, { fault: "use case always fails" }).handler], {
                retryLimit: 1,
                deadLetters: async deadLetter => void deadLetters.push(deadLetter),
            })

            // when
            const [dead] = await commit(noted("dead"))

            // then
            expect(
                await h.eventually(
                    async () => deadLetters,
                    held => held.length > 0,
                ),
            ).toEqual([{ queue: "testing.noting", type: "testing:noted", id: dead?.id }])
        })

        it("should count an attempt that timed out as failed, to a dead letter", async () => {
            // given
            const deadLetters: DeadLetter[] = []
            await run([defineHandler(Noted, "testing.hanging", hang, { timeoutSeconds: TIMEOUT_SECONDS })], {
                retryLimit: 1,
                deadLetters: async deadLetter => void deadLetters.push(deadLetter),
            })

            // when
            const [dead] = await commit(noted("hung"))

            // then
            expect(
                await h.eventually(
                    async () => deadLetters,
                    held => held.length > 0,
                ),
            ).toEqual([{ queue: "testing.hanging", type: "testing:noted", id: dead?.id }])
        })

        it("should hand a dead letter again whose handler failed", async () => {
            // given
            const deadLetters: DeadLetter[] = []
            let attempts = 0
            await run([noting(h, { fault: "use case always fails" }).handler], {
                retryLimit: 0,
                deadLetters: async deadLetter => {
                    attempts++
                    if (attempts === 1) {
                        throw new Error("the mail failed")
                    }
                    deadLetters.push(deadLetter)
                },
            })

            // when
            const [dead] = await commit(noted("dead again"))

            // then
            expect(
                await h.eventually(
                    async () => deadLetters,
                    held => held.length > 0,
                ),
            ).toEqual([{ queue: "testing.noting", type: "testing:noted", id: dead?.id }])
        })

        it("should leave the bus without what a relay published before it crashed", async () => {
            // given
            await run([noting(h).handler], { relay: false })
            const [crashed] = await commit(noted("crashed"))
            await h.relayTransactions
                .transaction(async tx => {
                    await h.publisher.publish(tx, await h.outboxReader.claim(tx, 50))
                    throw new Error("the relay crashed before its commit")
                })
                .catch(() => undefined)
            await h.relayTransactions.transaction(async tx =>
                h.outboxReader.markRelayed(tx, crashed === undefined ? [] : [crashed.id]),
            )

            // when
            await h.relayTransactions.transaction(tx => h.publisher.publish(tx, [noted("published")]))

            // then
            expect(await notesOnce(notes => notes.includes("published"))).toEqual(["published"])
        })
    })

    describe(`outbox reader on ${implementation}`, () => {
        it("should claim unrelayed messages oldest first, up to its limit", async () => {
            // given
            const [first] = await commit(noted("first"))
            const [second] = await commit(noted("second"))
            await commit(noted("third"))

            // when
            const claimed = await h.relayTransactions.transaction(tx => h.outboxReader.claim(tx, 2))

            // then
            expect(claimed.map(({ id }) => id)).toEqual([first?.id, second?.id])
        })

        it("should claim nothing it marked relayed", async () => {
            // given
            await commit(noted("relayed"))
            await h.relayTransactions.transaction(async tx => {
                const claimed = await h.outboxReader.claim(tx, 50)
                await h.outboxReader.markRelayed(
                    tx,
                    claimed.map(({ id }) => id),
                )
            })

            // when
            const claimed = await h.relayTransactions.transaction(tx => h.outboxReader.claim(tx, 50))

            // then
            expect(claimed).toEqual([])
        })

        it("should leave unrelayed what a relay claimed, published and marked before it crashed", async () => {
            // given
            const [crashed] = await commit(noted("crashed"))
            await h.relayTransactions
                .transaction(async tx => {
                    const claimed = await h.outboxReader.claim(tx, 50)
                    await h.publisher.publish(tx, claimed)
                    await h.outboxReader.markRelayed(
                        tx,
                        claimed.map(({ id }) => id),
                    )
                    throw new Error("the relay crashed before its commit")
                })
                .catch(() => undefined)

            // when
            const claimed = await h.relayTransactions.transaction(tx => h.outboxReader.claim(tx, 50))

            // then
            expect(claimed.map(({ id }) => id)).toEqual([crashed?.id])
        })

        it("should hand no message another relay holds", async () => {
            // given
            await commit(noted("held"))

            // when
            const second = await h.relayTransactions.transaction(async tx => {
                await h.outboxReader.claim(tx, 50)
                return h.relayTransactions.transaction(other => h.outboxReader.claim(other, 50))
            })

            // then
            expect(second).toEqual([])
        })

        it("should read a message as it was written", async () => {
            // given
            const [written] = await commit(noted("as written", 7))

            // when
            const claimed = await h.relayTransactions.transaction(tx => h.outboxReader.claim(tx, 50))

            // then
            expect(claimed).toEqual([written])
        })
    })

    describe(`message claims on ${implementation}`, () => {
        it.each([
            ["accept a first claim", 0, true],
            ["refuse a claim of a message id claimed before", 1, false],
        ] as const)("should %s", async (_, earlierClaims, expected) => {
            // given
            const id = noted("claimed").id
            for (let claim = 0; claim < earlierClaims; claim++) {
                await h.transactions.transaction(tx => h.claims.claim(tx, id))
            }

            // when
            const claimed = await h.transactions.transaction(tx => h.claims.claim(tx, id))

            // then
            expect(claimed).toBe(expected)
        })

        it("should refuse a second claim within the transaction of the first", async () => {
            // given
            const id = noted("twice").id

            // when
            const second = await h.transactions.transaction(async tx => {
                await h.claims.claim(tx, id)
                return h.claims.claim(tx, id)
            })

            // then
            expect(second).toBe(false)
        })

        it("should forget a claim whose transaction rolled back", async () => {
            // given
            const id = noted("rolled back").id
            await h.transactions
                .transaction(async tx => {
                    await h.claims.claim(tx, id)
                    throw new Error("the use case failed")
                })
                .catch(() => undefined)

            // when
            const claimed = await h.transactions.transaction(tx => h.claims.claim(tx, id))

            // then
            expect(claimed).toBe(true)
        })
    })

    describe(`clock on ${implementation}`, () => {
        it("should call a scheduled task with the slot it fires for, a whole minute", async () => {
            // given
            const { task, calls } = ticking()
            await run([], { scheduledTasks: [task] })

            // when
            await h.nextSlot()

            // then
            const [slot] = await h.eventually(
                async () => [...calls],
                called => called.length > 0,
            )
            expect(slot?.slice(-8)).toBe(":00.000Z")
        })

        it("should call each slot once, however many processes run the clock", async () => {
            // given
            const { task, calls } = ticking()
            await run([], { scheduledTasks: [task] })
            await run([], { scheduledTasks: [task] })

            // when
            await h.nextSlot()
            await h.eventually(
                async () => calls.length,
                count => count > 0,
            )
            await h.nextSlot()

            // then
            const called = await h.eventually(
                async () => [...calls],
                slots => slots.length > 1,
            )
            expect(new Set(called).size).toBe(called.length)
        })

        it("should call a slot once across a process restart", async () => {
            // given
            const { task, calls } = ticking()
            const stopped = await run([], { scheduledTasks: [task] })
            await h.nextSlot()
            await h.eventually(
                async () => calls.length,
                count => count > 0,
            )
            await stopped.stop()

            // when
            await run([], { scheduledTasks: [task] })
            await h.nextSlot()

            // then
            const called = await h.eventually(
                async () => [...calls],
                slots => slots.length > 1,
            )
            expect(called).toHaveLength(2)
            expect(new Set(called).size).toBe(called.length)
        })

        it("should call a scheduled task that threw again with the same slot", async () => {
            // given
            const { task, calls } = ticking({ fail: "first" })
            await run([], { scheduledTasks: [task] })

            // when
            await h.nextSlot()

            // then
            const called = await h.eventually(
                async () => [...calls],
                slots => slots.filter(slot => slot === slots[0]).length > 1,
            )
            expect(called.filter(slot => slot === called[0])).toHaveLength(2)
        })

        it("should call a scheduled task that keeps failing at its next slot", async () => {
            // given
            const { task, calls } = ticking({ fail: "always" })
            await run([], { scheduledTasks: [task] })
            await h.nextSlot()
            await h.eventually(
                async () => calls.length,
                count => count > 0,
            )

            // when
            await h.nextSlot()

            // then
            const called = await h.eventually(
                async () => new Set(calls),
                slots => slots.size > 1,
            )
            expect(called.size).toBe(2)
        })

        it("should call a slot missed while no process ran once at the start", async () => {
            // given
            const { task, calls } = ticking()
            const stopped = await run([], { scheduledTasks: [task] })
            await stopped.stop()
            await h.nextSlot()
            await h.nextSlot()
            await h.nextSlot()

            // when
            await run([], { scheduledTasks: [task] })

            // then
            await h.eventually(
                async () => calls.length,
                count => count > 0,
            )
            await h.nextSlot()
            const called = await h.eventually(
                async () => [...calls],
                slots => slots.length > 1,
            )
            expect(called).toHaveLength(2)
            expect(new Set(called).size).toBe(2)
        })
    })
}
