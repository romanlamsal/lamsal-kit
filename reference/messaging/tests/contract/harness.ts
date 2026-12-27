// What a contract suite runs on: one implementation of every port, and a store of a test system's own records that
// its handlers write. The fake and the Postgres implementation each build one.

import type {
    DeadLetterHandler,
    Handler,
    MessageClaims,
    Messaging,
    Outbox,
    OutboxReader,
    ScheduledTask,
    Transactions,
} from "../../src/index.ts"
import type { BusPublisher } from "../../src/relay.ts"

/** A test system's records: notes, each written for one message, or kept per subject at its highest revision. */
export type Notes<Tx> = {
    add: (tx: Tx, note: string) => Promise<void>
    /** Keeps `subject`'s note at `revision` unless one of a higher or equal revision is held: idempotent by revision. */
    keepNewest: (tx: Tx, subject: string, revision: number, note: string) => Promise<void>
    list: () => Promise<string[]>
}

/**
 * What a process's messaging runs besides its handlers: the relay, unless told none, the scheduled tasks, and how a
 * delivery is retried and dead-lettered.
 */
export type MessagingOptions = {
    relay?: boolean
    retryLimit?: number | undefined
    deadLetters?: DeadLetterHandler
    scheduledTasks?: readonly ScheduledTask[]
}

export type Harness<Tx, RelayTx> = {
    /** The test system's store, which its use cases write through, its outbox included. */
    transactions: Transactions<Tx>
    outbox: Outbox<Tx>
    claims: MessageClaims<Tx>
    notes: Notes<Tx>
    /** A second process writing the same outbox through a store of its own. */
    otherProcess: { transactions: Transactions<Tx>; outbox: Outbox<Tx> }
    /** The relay's store, in which it reads the outbox and publishes to the bus. */
    relayTransactions: Transactions<RelayTx>
    outboxReader: OutboxReader<RelayTx>
    publisher: BusPublisher<RelayTx>
    /**
     * The relay, the bus and the clock of one process, handed the outbox reader unless told none. A delivery failing
     * `retryLimit + 1` times, each retried after about a second, is a dead letter, handed to `deadLetters`.
     */
    messaging: (handlers: readonly Handler[], options?: MessagingOptions) => Messaging
    /** Lets the next slot of every scheduled task started come: the fake fires it, on Postgres it is made due. */
    nextSlot: () => Promise<void>
    /** Answers `observe` once the messaging started has moved everything on, or `until` holds: fake or real. */
    eventually: <T>(observe: () => Promise<T>, until: (value: T) => boolean) => Promise<T>
    /** Empties the outbox, the notes, the bus's jobs and the clock's schedules, between tests. */
    reset: () => Promise<void>
}
