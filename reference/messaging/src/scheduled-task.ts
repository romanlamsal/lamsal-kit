import { slotAfter } from "./cron.ts"
import { assertQueueName, assertTimeout, DEFAULT_TIMEOUT_SECONDS } from "./handler.ts"
import type { ScheduledTask } from "./ports.ts"

/**
 * A scheduled task under a name of its own, which is its queue's. Throws for a cron or a time zone that cannot be read.
 * Its timeout is chosen as a handler's is.
 */
export const defineScheduledTask = (
    name: string,
    cron: string,
    run: (slot: Date) => Promise<void>,
    { timeZone = "UTC", timeoutSeconds = DEFAULT_TIMEOUT_SECONDS }: { timeZone?: string; timeoutSeconds?: number } = {},
): ScheduledTask => {
    assertQueueName(name)
    assertTimeout(timeoutSeconds)
    slotAfter({ cron, timeZone }, new Date())
    return { name, cron, timeZone, timeoutSeconds, run }
}
