// The envelope every message travels in. `id`, the same on every delivery; `type`, `<system>:<event>`, a breaking change
// written beside the old as `:v2`; `subject`, the id of what it tells of; `revision`, the subject's, counted by its owner,
// so that a reader can tell the order; `payload`, parsed by the message's one schema.
import { z } from "zod"

/** A message as the outbox keeps it and the bus carries it, its payload not yet parsed by its schema. */
export const Envelope = z.object({
    id: z.uuid(),
    type: z
        .string()
        .regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*(:v([2-9]|[1-9]\d+))?$/, "<system>:<event>, or <system>:<event>:v<n>"),
    subject: z.string().min(1),
    revision: z.int().positive().optional(),
    payload: z.unknown(),
})
export type Envelope = z.infer<typeof Envelope>

/** One message's type and payload schema: what its writer writes with and every reader parses with. */
export type MessageDefinition<Type extends string = string, Payload extends z.ZodType = z.ZodType> = {
    readonly type: Type
    readonly payload: Payload
    /** Parses an envelope as this message; throws on another type or a payload its schema refuses. */
    readonly parse: (envelope: unknown) => Message<Type, z.infer<Payload>>
    /** A new message of this type, its payload parsed, a fresh id unless given one. */
    readonly create: (message: {
        id?: string
        subject: string
        revision?: number
        payload: z.input<Payload>
    }) => Message<Type, z.infer<Payload>>
}

/** A parsed message: its envelope, its payload typed by its schema. */
export type Message<Type extends string = string, Payload = unknown> = {
    id: string
    type: Type
    subject: string
    revision?: number
    payload: Payload
}

/** Declares a message: its type and its payload's schema. */
export const defineMessage = <const Type extends string, Payload extends z.ZodType>(
    type: Type,
    payload: Payload,
): MessageDefinition<Type, Payload> => {
    const parse = (envelope: unknown): Message<Type, z.infer<Payload>> => {
        const { id, type: parsedType, subject, revision, payload: raw } = Envelope.parse(envelope)
        if (parsedType !== type) {
            throw new Error(`A message of type ${parsedType} parsed as ${type}`)
        }
        const message = { id, type, subject, payload: payload.parse(raw) }
        return revision === undefined ? message : { ...message, revision }
    }
    return {
        type,
        payload,
        parse,
        create: ({ id = crypto.randomUUID(), ...message }) => parse({ ...message, id, type }),
    }
}

/** The namespace of the ids `derivedMessageId` derives, any fixed UUID. */
const DERIVED_ID_NAMESPACE = "5b0c1d5e-6a0f-4c1b-9d55-3f2a7c8e4b61"

/**
 * A message id derived from `names`, the same for the same names on every call, in any process: a UUID v5 (RFC 9562)
 * in a fixed namespace. For a message whose writer must tell a repeat by its id, as one a scheduled task writes for its
 * Slot and an item.
 */
export const derivedMessageId = async (...names: readonly string[]): Promise<string> => {
    const namespace = Uint8Array.from(DERIVED_ID_NAMESPACE.replaceAll("-", "").match(/../g) ?? [], byte =>
        Number.parseInt(byte, 16),
    )
    const name = new TextEncoder().encode(JSON.stringify(names))
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array([...namespace, ...name])))
    const bytes = hash.slice(0, 16)
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
