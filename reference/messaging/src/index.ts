// The pure entry: messages, handlers, scheduled tasks and the ports. It loads anywhere, so a published language may
// declare its messages with it. Postgres is `./postgres`, the fakes `./fake`.
export { DEFAULT_TIMEOUT_SECONDS, defineHandler } from "./handler.ts"
export { defineMessage, derivedMessageId, Envelope, type Message, type MessageDefinition } from "./message.ts"
export type {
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
export { defineScheduledTask } from "./scheduled-task.ts"
