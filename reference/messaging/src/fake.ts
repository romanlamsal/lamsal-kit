// Fakes of each port. A system's fake store opens its transactions with
// `fakeTransactions` too, so one `FakeTransaction` carries its records' writes, its outbox's and its claims, and
// commits them together or not at all. The fake relay and bus deliver to the handlers subscribed, in-process, and
// `drain` runs them until nothing is left, so a system's messages run through its own handlers in a default-suite test.
// The fake clock fires a Slot only when a test says so, and `drain` runs its firings too.
import { assertOwnQueues, RETRY_LIMIT } from "./handler.ts"
import type { Envelope } from "./message.ts"
import type {
    DeadLetter,
    DeadLetterHandler,
    Handler,
    MessageClaims,
    Messaging,
    Outbox,
    OutboxReader,
    ScheduledTask,
    Transactions,
} from "./ports.ts"
import { type BusPublisher, createRelay } from "./relay.ts"

type Write = {
    /** Throws where the store refuses the write: it fails the whole transaction, before anything is applied. */
    check?: () => void
    apply: () => void
}

/** A transaction of a fake store: its writes land at commit, all or none. */
export class FakeTransaction {
    readonly #writes: Write[] = []
    readonly #settled: (() => void)[] = []

    /** Records a write, applied only once the transaction commits. */
    write(write: Write): void {
        this.#writes.push(write)
    }

    /** Runs once the transaction has committed or rolled back, as a lock released. */
    onSettled(release: () => void): void {
        this.#settled.push(release)
    }

    commit(): void {
        for (const { check } of this.#writes) {
            check?.()
        }
        for (const { apply } of this.#writes) {
            apply()
        }
    }

    settle(): void {
        for (const release of this.#settled) {
            release()
        }
    }
}

export const fakeTransactions = (): Transactions<FakeTransaction> => ({
    transaction: async work => {
        const tx = new FakeTransaction()
        try {
            const result = await work(tx)
            tx.commit()
            return result
        } finally {
            tx.settle()
        }
    },
})

/** A fake outbox, written by a service and read by the relay; `written` answers every message it committed. */
export type FakeOutbox = Outbox<FakeTransaction> &
    OutboxReader<FakeTransaction> & {
        written: () => Envelope[]
    }

export const fakeOutbox = (name = "fake_outbox"): FakeOutbox => {
    const rows: { envelope: Envelope; relayed: boolean }[] = []
    const held = new Set<string>()
    return {
        name,
        write: async (tx, envelopes) => {
            tx.write({
                check: () => {
                    for (const { id } of envelopes) {
                        if (rows.some(row => row.envelope.id === id)) {
                            throw new Error(`Message ${id} is in ${name} already`)
                        }
                    }
                },
                apply: () => {
                    rows.push(...envelopes.map(envelope => ({ envelope, relayed: false })))
                },
            })
        },
        claim: async (tx, limit) => {
            const claimed = rows.filter(row => !row.relayed && !held.has(row.envelope.id)).slice(0, limit)
            for (const { envelope } of claimed) {
                held.add(envelope.id)
            }
            tx.onSettled(() => {
                for (const { envelope } of claimed) {
                    held.delete(envelope.id)
                }
            })
            return claimed.map(({ envelope }) => envelope)
        },
        markRelayed: async (tx, ids) => {
            tx.write({
                apply: () => {
                    for (const row of rows) {
                        if (ids.includes(row.envelope.id)) {
                            row.relayed = true
                        }
                    }
                },
            })
        },
        written: () => rows.map(({ envelope }) => envelope),
    }
}

export const fakeMessageClaims = (): MessageClaims<FakeTransaction> => {
    const claimed = new Set<string>()
    const pending = new WeakMap<FakeTransaction, Set<string>>()
    return {
        claim: async (tx, messageId) => {
            const ownClaims = pending.get(tx) ?? new Set<string>()
            pending.set(tx, ownClaims)
            if (claimed.has(messageId) || ownClaims.has(messageId)) {
                return false
            }
            ownClaims.add(messageId)
            tx.write({
                check: () => {
                    if (claimed.has(messageId)) {
                        throw new Error(`Message ${messageId} was claimed already`)
                    }
                },
                apply: () => {
                    claimed.add(messageId)
                },
            })
            return true
        },
    }
}

export type FakeBusOptions = {
    /** Where a delivery failing `retryLimit + 1` times goes, as a dead letter. */
    deadLetters: DeadLetterHandler
    retryLimit?: number | undefined
}

/**
 * A fake bus: its jobs, one per subscribed queue and message, outlive a stop as the real ones do, and a handler that
 * throws leaves its job to be delivered again, until it failed `retryLimit + 1` times: then it is a dead letter, handed
 * to the dead-letter handler until that returns. `deliverOnce` hands each job and dead letter waiting to its handler
 * once.
 */
export type FakeBus = BusPublisher<FakeTransaction> & {
    start: (handlers: readonly Handler[], options: FakeBusOptions) => void
    stop: () => void
    /**
     * Hands each waiting job and dead letter to its handler once; answers how many were acknowledged, how many became
     * dead letters, and the errors of the rest.
     */
    deliverOnce: () => Promise<{ acknowledged: number; deadLettered: number; failures: unknown[] }>
}

/** A message for one queue, and the attempts begun on it. */
type Job = { queue: string; envelope: Envelope; attempts: number }

export const fakeBus = (): FakeBus => {
    const subscriptions = new Map<string, Set<string>>()
    const jobs: Job[] = []
    const deadLetters: DeadLetter[] = []
    let handlers = new Map<string, Handler>()
    let options: { deadLetters: DeadLetterHandler; retryLimit: number } | undefined
    return {
        publish: async (tx, envelopes) => {
            tx.write({
                apply: () => {
                    for (const envelope of envelopes) {
                        for (const queue of subscriptions.get(envelope.type) ?? []) {
                            if (!jobs.some(job => job.queue === queue && job.envelope.id === envelope.id)) {
                                jobs.push({ queue, envelope, attempts: 0 })
                            }
                        }
                    }
                },
            })
        },
        start: (started, { deadLetters: deadLetterHandler, retryLimit = RETRY_LIMIT }) => {
            handlers = new Map(started.map(handler => [handler.queue, handler]))
            options = { deadLetters: deadLetterHandler, retryLimit }
            for (const { type, queue } of started) {
                subscriptions.set(type, (subscriptions.get(type) ?? new Set()).add(queue))
            }
        },
        stop: () => {
            handlers = new Map()
            options = undefined
        },
        deliverOnce: async () => {
            let acknowledged = 0
            let deadLettered = 0
            const failures: unknown[] = []
            if (options === undefined) {
                return { acknowledged, deadLettered, failures }
            }
            // Narrowed for the callbacks below.
            const settings = options
            /** An attempt that threw or timed out: its job is delivered again, or a dead letter once out of retries. */
            const failed = (job: Job, error: unknown) => {
                if (job.attempts <= settings.retryLimit) {
                    failures.push(error)
                    return
                }
                jobs.splice(jobs.indexOf(job), 1)
                deadLetters.push({ queue: job.queue, type: job.envelope.type, id: job.envelope.id })
                deadLettered++
            }
            const deliver = async (handler: Handler, job: Job) => {
                const attempt = ++job.attempts
                // A copy, as the bus hands each delivery its own parse of the job.
                const handled = handler.handle(structuredClone(job.envelope)).then(
                    () => ({ failed: false as const }),
                    (error: unknown) => ({ failed: true as const, error }),
                )
                let timer: NodeJS.Timeout | undefined
                const timedOut = new Promise<"timed out">(resolve => {
                    timer = setTimeout(() => resolve("timed out"), handler.timeoutSeconds * 1_000)
                })
                const outcome = await Promise.race([handled, timedOut])
                clearTimeout(timer)
                if (outcome !== "timed out") {
                    if (outcome.failed) {
                        failed(job, outcome.error)
                    } else {
                        jobs.splice(jobs.indexOf(job), 1)
                        acknowledged++
                    }
                    return
                }
                failed(job, new Error(`An attempt on ${job.queue} timed out`))
                // Not stopped: ending, it settles its job only while no other attempt began, as a success.
                void handled.then(late => {
                    if (!late.failed && job.attempts === attempt && jobs.includes(job)) {
                        jobs.splice(jobs.indexOf(job), 1)
                    }
                })
            }
            // Each queue its jobs one at a time, in order. A handler that has not returned by the next macrotask, a slow
            // one, holds up no other queue: the rest go on beside it, as the bus works them.
            const queues = new Map<string, Promise<void>>()
            for (const job of [...jobs]) {
                const handler = handlers.get(job.queue)
                if (handler === undefined) {
                    continue
                }
                const delivery = (queues.get(job.queue) ?? Promise.resolve()).then(() => deliver(handler, job))
                queues.set(job.queue, delivery)
                await Promise.race([delivery, new Promise(resolve => setImmediate(resolve))])
            }
            await Promise.all(queues.values())
            for (const deadLetter of [...deadLetters]) {
                try {
                    await options.deadLetters({ ...deadLetter })
                    deadLetters.splice(deadLetters.indexOf(deadLetter), 1)
                    acknowledged++
                } catch (error) {
                    failures.push(error)
                }
            }
            return { acknowledged, deadLettered, failures }
        },
    }
}

/**
 * A fake clock: its Firings, one per scheduled task and Slot, outlive a stop as the real ones do, and a task that
 * throws leaves its Firing to be run again. Its schedules outlive a stop too. As the real clock keeps only a task's next
 * Firing waiting, writing the one after once it is claimed, a Slot fired while one of the task's Firings waits never
 * run fires nothing: Slots missed while no process ran collapse into one call.
 */
export type FakeClock = {
    start: (tasks: readonly ScheduledTask[]) => void
    stop: () => void
    /**
     * Fires `slot` of the task named, to be run by the next `deliverOnce`; a Slot fired before, or while a Firing of the
     * task waits never run, fires nothing. Throws for a task no process ever scheduled.
     */
    fire: (name: string, slot: Date) => void
    /** Runs each waiting Firing once; answers how many succeeded and the errors of the rest. */
    deliverOnce: () => Promise<{ acknowledged: number; failures: unknown[] }>
}

export const fakeClock = (): FakeClock => {
    const scheduled = new Set<string>()
    const fired = new Set<string>()
    const firings: { name: string; slot: Date; run: boolean }[] = []
    let tasks = new Map<string, ScheduledTask>()
    return {
        start: started => {
            for (const task of started) {
                tasks.set(task.name, task)
                scheduled.add(task.name)
            }
        },
        stop: () => {
            tasks = new Map()
        },
        fire: (name, slot) => {
            if (!scheduled.has(name)) {
                throw new Error(`No scheduled task ${name}`)
            }
            const key = `${name} ${slot.toISOString()}`
            if (!fired.has(key) && !firings.some(firing => firing.name === name && !firing.run)) {
                fired.add(key)
                firings.push({ name, slot: new Date(slot), run: false })
            }
        },
        deliverOnce: async () => {
            let acknowledged = 0
            const failures: unknown[] = []
            for (const firing of [...firings]) {
                const task = tasks.get(firing.name)
                if (task === undefined) {
                    continue
                }
                firing.run = true
                try {
                    await task.run(new Date(firing.slot))
                    firings.splice(firings.indexOf(firing), 1)
                    acknowledged++
                } catch (error) {
                    failures.push(error)
                }
            }
            return { acknowledged, failures }
        },
    }
}

/** The relay, the bus and the clock of one fake process; `drain` relays and delivers until nothing is left. */
export type FakeMessaging = Messaging & {
    /**
     * Relays, delivers and runs the clock's firings until no outbox holds an unrelayed message and no job or firing
     * waits. Throws the handlers' and tasks' errors where two rounds in a row fail and move nothing on: one that keeps
     * failing.
     */
    drain: () => Promise<void>
}

export const fakeMessaging = ({
    transactions = fakeTransactions(),
    outboxes,
    bus,
    handlers,
    deadLetters,
    retryLimit,
    clock = fakeClock(),
    scheduledTasks = [],
}: {
    transactions?: Transactions<FakeTransaction>
    outboxes: readonly OutboxReader<FakeTransaction>[]
    bus: FakeBus
    handlers: readonly Handler[]
    clock?: FakeClock
    scheduledTasks?: readonly ScheduledTask[]
} & FakeBusOptions): FakeMessaging => {
    assertOwnQueues(handlers, scheduledTasks)
    const relay = createRelay({ transactions, outboxes, bus })
    let started = false
    return {
        start: async () => {
            bus.start(handlers, { deadLetters, retryLimit })
            clock.start(scheduledTasks)
            started = true
        },
        stop: async () => {
            bus.stop()
            clock.stop()
            started = false
        },
        drain: async () => {
            if (!started) {
                throw new Error("Start fake messaging before draining it")
            }
            let stuck = false
            for (;;) {
                const relayed = await relay.relayOnce()
                const delivered = await bus.deliverOnce()
                const fired = await clock.deliverOnce()
                const failures = [...delivered.failures, ...fired.failures]
                const moved = relayed + delivered.acknowledged + delivered.deadLettered + fired.acknowledged > 0
                if (failures.length === 0 && !moved) {
                    return
                }
                if (failures.length > 0 && !moved && stuck) {
                    throw new AggregateError(failures, "A handler or scheduled task keeps failing")
                }
                stuck = failures.length > 0 && !moved
            }
        },
    }
}
