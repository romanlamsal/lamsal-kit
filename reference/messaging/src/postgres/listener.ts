import { Client, type ClientConfig } from "pg"

/** How often the listener asks its connection whether it still answers, and how long it waits for the answer. */
export type Heartbeat = { everyMs: number; timeoutMs: number }

/** Every 60 s, 10 s for the answer: a connection that died silently is noticed within about a minute */
export const HEARTBEAT: Heartbeat = { everyMs: 60_000, timeoutMs: 10_000 }

/** The wait before the first try to reconnect, doubling up to the longest. */
const RECONNECT_FIRST_MS = 1_000
const RECONNECT_LONGEST_MS = 30_000

export type Listener = { stop: () => Promise<void> }

/**
 * Calls `notified` on each notification of `channel`. `LISTEN` lives as long as its session, so this holds a connection
 * of its own, which a pooler handing out connections per transaction cannot give.
 *
 * A lost connection is reconnected with backoff, and `reconnected` called then: what was written meanwhile notified no
 * one. The first connection failing throws.
 */
export const listen = async (
    connection: ClientConfig,
    channel: string,
    { notified, reconnected }: { notified: () => void; reconnected: () => void },
    heartbeat: Heartbeat,
): Promise<Listener> => {
    let stopped = false
    let current: Client | undefined
    let beating: NodeJS.Timeout | undefined
    let retrying: NodeJS.Timeout | undefined

    const open = async () => {
        const client = new Client({
            ...connection,
            connectionTimeoutMillis: heartbeat.timeoutMs,
            query_timeout: heartbeat.timeoutMs,
        })
        // Each failure is handled where it shows: by `lost` once connected, by the rejection before.
        client.on("error", () => undefined)
        client.on("notification", ({ channel: notifiedOn }) => {
            if (notifiedOn === channel) {
                notified()
            }
        })
        try {
            await client.connect()
            await client.query(`LISTEN "${channel}"`)
        } catch (error) {
            await client.end().catch(() => undefined)
            throw error
        }
        return client
    }

    const watch = (client: Client) => {
        current = client
        let gone = false
        const lost = () => {
            if (gone || stopped) {
                return
            }
            gone = true
            clearInterval(beating)
            current = undefined
            // Not awaited: a connection that died silently may never answer its end.
            void client.end().catch(() => undefined)
            // LOG: warn, the listener lost its connection; it reconnects.
            reconnect(RECONNECT_FIRST_MS)
        }
        client.on("error", lost)
        client.on("end", lost)
        beating = setInterval(() => {
            client.query("SELECT 1").catch(lost)
        }, heartbeat.everyMs)
    }

    /** Tries to reconnect once; failing, tries again later, unless stopped meanwhile. */
    const tryReconnecting = async (waitMs: number) => {
        let client: Client
        try {
            client = await open()
        } catch {
            // LOG: debug, the listener could not reconnect yet.
            if (!stopped) {
                reconnect(Math.min(waitMs * 2, RECONNECT_LONGEST_MS))
            }
            return
        }
        if (stopped) {
            await client.end().catch(() => undefined)
            return
        }
        watch(client)
        // LOG: info, the listener reconnected.
        reconnected()
    }

    let reconnecting: Promise<void> | undefined
    const reconnect = (waitMs: number) => {
        retrying = setTimeout(() => {
            reconnecting = tryReconnecting(waitMs).finally(() => {
                reconnecting = undefined
            })
        }, waitMs)
    }

    watch(await open())
    return {
        stop: async () => {
            stopped = true
            clearInterval(beating)
            clearTimeout(retrying)
            // A reconnect in flight ends its connection itself, stopped.
            await reconnecting
            // A connection that died silently, unnoticed yet, never answers its end.
            let waiting: NodeJS.Timeout | undefined
            await Promise.race([
                current?.end().catch(() => undefined),
                new Promise(resolve => {
                    waiting = setTimeout(resolve, heartbeat.timeoutMs)
                }),
            ])
            clearTimeout(waiting)
        },
    }
}
