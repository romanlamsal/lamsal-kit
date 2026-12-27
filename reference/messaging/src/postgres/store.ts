// The systems' side: their outbox, its reader and their message claims, through Drizzle. What a use case writes joins its
// transaction, any Drizzle transaction on Postgres.
import { and, asc, getTableName, inArray, isNull } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core"
import type { PoolClient } from "pg"
import { Envelope } from "../message.ts"
import type { MessageClaims, Outbox, OutboxReader } from "../ports.ts"
import type { MessageClaimsTable, OutboxTable } from "./tables.ts"

/** What the adapters use of a Drizzle transaction, whichever driver it runs on. */
export type DrizzleTransaction = Pick<PgDatabase<PgQueryResultHKT>, "insert" | "select" | "update" | "delete">

export const postgresOutbox = (table: OutboxTable): Outbox<DrizzleTransaction> => ({
    write: async (tx, envelopes) => {
        if (envelopes.length > 0) {
            await tx.insert(table).values(
                envelopes.map(({ id, type, subject, revision, payload }) => ({
                    id,
                    type,
                    subject,
                    revision: revision ?? null,
                    payload,
                })),
            )
        }
    },
})

/** Reads in the relay's transaction, which is plain `pg`. */
export const postgresOutboxReader = (table: OutboxTable): OutboxReader<PoolClient> => ({
    name: getTableName(table),
    claim: async (tx, limit) => {
        const rows = await drizzle({ client: tx })
            .select({
                id: table.id,
                type: table.type,
                subject: table.subject,
                revision: table.revision,
                payload: table.payload,
            })
            .from(table)
            .where(isNull(table.relayedAt))
            .orderBy(asc(table.writtenAt), asc(table.id))
            .limit(limit)
            .for("update", { skipLocked: true })
        return rows.map(({ revision, ...row }) => Envelope.parse(revision === null ? row : { ...row, revision }))
    },
    markRelayed: async (tx, ids) => {
        if (ids.length > 0) {
            await drizzle({ client: tx })
                .update(table)
                .set({ relayedAt: new Date() })
                .where(and(inArray(table.id, [...ids]), isNull(table.relayedAt)))
        }
    },
})

/** A claim is an insert the primary key refuses a second time; a racing one waits for the first to commit or not. */
export const postgresMessageClaims = (table: MessageClaimsTable): MessageClaims<DrizzleTransaction> => ({
    claim: async (tx, messageId) => {
        const claimed = await tx
            .insert(table)
            .values({ messageId })
            .onConflictDoNothing()
            .returning({ messageId: table.messageId })
        return claimed.length > 0
    },
})
