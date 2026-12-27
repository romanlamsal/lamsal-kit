// The ports messaging offers. Each is generic over the transaction `Tx` it takes part in: the store's on Postgres, a
// `FakeTransaction` in a test.
import type { Envelope } from "./message.ts"

/** Opens a transaction on one store; commits when `work` returns, rolls back when it throws. */
export type Transactions<Tx> = {
    transaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>
}

/** What a service writes its messages through, inside its use case's transaction. */
export type Outbox<Tx> = {
    write: (tx: Tx, messages: readonly Envelope[]) => Promise<void>
}

/** What the relay reads one system's outbox through, and marks it by, inside the relay's own transaction. */
export type OutboxReader<Tx> = {
    /** The outbox's name, to tell which one failed. */
    readonly name: string
    /** Up to `limit` unrelayed messages, oldest first, none another transaction holds. */
    claim: (tx: Tx, limit: number) => Promise<Envelope[]>
    markRelayed: (tx: Tx, ids: readonly string[]) => Promise<void>
}

/**
 * The message ids one system's use cases acted on. A use case claims its message's id in the transaction that commits
 * its writes: `false` when it was claimed before, and the use case then writes nothing and succeeds. A second claim
 * racing the first never commits beside it.
 */
export type MessageClaims<Tx> = {
    claim: (tx: Tx, messageId: string) => Promise<boolean>
}

/** `handle` returns once its use case committed, or throws, and the message is delivered again. */
export type Handler = {
    /**
     * Its own: one queue per handler, so that each fails and is retried alone. Its jobs in the database go by this name:
     * renamed, the handler no longer gets those waiting.
     */
    readonly queue: string
    readonly type: string
    /** How long an attempt may run before it counts as failed and is tried again; it is not stopped. */
    readonly timeoutSeconds: number
    readonly handle: (envelope: Envelope) => Promise<void>
}

/**
 * What the clock calls at each Firing, with its Slot. A `run` that throws is called again with the same Slot; the next
 * Slot comes regardless. Slots missed while no process ran collapse into one call at the next start, so `run` looks at
 * everything due, never at what changed since the last call.
 */
export type ScheduledTask = {
    readonly name: string
    readonly cron: string
    /** The IANA time zone `cron` is read in. */
    readonly timeZone: string
    /** How long a call may run before it counts as failed and is called again; it is not stopped. */
    readonly timeoutSeconds: number
    readonly run: (slot: Date) => Promise<void>
}

/** The relay, the bus and the clock of one process, started and stopped together. */
export type Messaging = {
    /**
     * Resolves once running. While the database is away it keeps trying: a process that must come up without it does not
     * await this.
     */
    start: () => Promise<void>
    /**
     * Claims nothing more and waits for the attempts running, at most `withinMs`. One still running then is tried again
     * after its timeout.
     */
    stop: (options?: { withinMs?: number }) => Promise<void>
}

/** A message whose handler ran out of retries, or a Firing, its type then `firing` and its id the Slot. */
export type DeadLetter = {
    readonly queue: string
    readonly type: string
    readonly id: string
}

/** Tells someone. Handed the same dead letter again until it returns. */
export type DeadLetterHandler = (deadLetter: DeadLetter) => Promise<void>
