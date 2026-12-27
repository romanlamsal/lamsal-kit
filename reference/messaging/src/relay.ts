// The relay. Each check of an outbox is transactions of the relay's own, until a batch comes back short: claim, publish
// to the bus, mark relayed, commit. It only writes jobs and calls no handler, so a slow one never holds it up.
import { coalesced } from "./coalesced.ts"
import { retryDelaySeconds } from "./handler.ts"
import type { Envelope } from "./message.ts"
import type { OutboxReader, Transactions } from "./ports.ts"

/** What the relay hands messages to the bus through, inside the relay's transaction. */
export type BusPublisher<Tx> = {
    publish: (tx: Tx, envelopes: readonly Envelope[]) => Promise<void>
}

export type Relay = {
    /** One check of every outbox; answers how many messages it relayed. */
    relayOnce: () => Promise<number>
    /** Checks every outbox soon: once more after the check running, if one is. */
    wake: () => void
    stop: () => Promise<void>
}

const RELAY_BATCH = 50

export const createRelay = <Tx>({
    transactions,
    outboxes,
    bus,
    onRelayed = () => undefined,
}: {
    transactions: Transactions<Tx>
    outboxes: readonly OutboxReader<Tx>[]
    bus: BusPublisher<Tx>
    /** Called after a check that relayed anything, its transactions committed. */
    onRelayed?: () => void
}): Relay => {
    const relayBatch = (outbox: OutboxReader<Tx>) =>
        transactions.transaction(async tx => {
            const envelopes = await outbox.claim(tx, RELAY_BATCH)
            if (envelopes.length > 0) {
                await bus.publish(tx, envelopes)
                await outbox.markRelayed(
                    tx,
                    envelopes.map(({ id }) => id),
                )
            }
            return envelopes.length
        })

    /** Checks every outbox, one failing holding up no other. */
    const check = async () => {
        let relayed = 0
        let failed = false
        for (const outbox of outboxes) {
            try {
                for (let batch = RELAY_BATCH; batch === RELAY_BATCH; ) {
                    batch = await relayBatch(outbox)
                    relayed += batch
                }
            } catch {
                // LOG: error, relaying `outbox.name` failed; its messages stay unrelayed until a later check.
                failed = true
            }
        }
        if (relayed > 0) {
            onRelayed()
        }
        return { relayed, failed }
    }

    // A failed check is tried again with backoff: a short outage of the database costs seconds, not the time until the
    // next notification or regular check.
    let failures = 0
    let retry: NodeJS.Timeout | undefined
    const checks = coalesced(async () => {
        clearTimeout(retry)
        const { failed } = await check()
        failures = failed ? failures + 1 : 0
        if (failed) {
            retry = setTimeout(checks.run, retryDelaySeconds(failures) * 1000)
        }
    })
    return {
        relayOnce: async () => (await check()).relayed,
        wake: checks.run,
        stop: async () => {
            await checks.stop()
            clearTimeout(retry)
        },
    }
}
