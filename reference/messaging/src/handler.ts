import type { z } from "zod"
import type { Message, MessageDefinition } from "./message.ts"
import type { Handler, ScheduledTask } from "./ports.ts"

/** How many times a failed delivery is retried before it is a dead letter: for about a day. */
export const RETRY_LIMIT = 300

/** How long a job waits after its `attempts`-th attempt failed: 1 s, doubling, at most 5 min. */
export const retryDelaySeconds = (attempts: number): number => Math.min(2 ** Math.max(attempts - 1, 0), 300)

/** How long an attempt may run unless its handler or scheduled task states its own. */
export const DEFAULT_TIMEOUT_SECONDS = 30 * 60

/** The queue of the dead letters' own jobs. */
export const DEAD_LETTER_QUEUE = "messaging.dead-letters"

export const assertTimeout = (timeoutSeconds: number): void => {
    if (!(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0)) {
        throw new Error(`A timeout is a positive number of seconds: ${timeoutSeconds}`)
    }
}

export const assertQueueName = (name: string): void => {
    if (!/^[\w.\-/]+$/.test(name)) {
        throw new Error(`A queue's name holds only letters, digits, _ . - and /: ${name}`)
    }
}

/** Throws where two handlers or scheduled tasks share a queue: one of them would silently never run. */
export const assertOwnQueues = (handlers: readonly Handler[], tasks: readonly ScheduledTask[]): void => {
    const seen = new Set([DEAD_LETTER_QUEUE])
    for (const queue of [...handlers.map(handler => handler.queue), ...tasks.map(task => task.name)]) {
        if (seen.has(queue)) {
            throw new Error(`Two handlers or scheduled tasks on one queue: ${queue}`)
        }
        seen.add(queue)
    }
}

/**
 * A handler of one message type under a queue of its own. `handle` gets the message parsed by its schema; one the
 * schema refuses fails the delivery.
 *
 * A timeout does not stop the attempt. So it must exceed the slowest run that is no hang, or two attempts overlap and
 * what they do outside the store, a mail, happens twice.
 */
export const defineHandler = <Type extends string, Payload extends z.ZodType>(
    definition: MessageDefinition<Type, Payload>,
    queue: string,
    handle: (message: Message<Type, z.infer<Payload>>) => Promise<void>,
    { timeoutSeconds = DEFAULT_TIMEOUT_SECONDS }: { timeoutSeconds?: number } = {},
): Handler => {
    assertQueueName(queue)
    assertTimeout(timeoutSeconds)
    return {
        queue,
        timeoutSeconds,
        type: definition.type,
        handle: envelope => handle(definition.parse(envelope)),
    }
}
