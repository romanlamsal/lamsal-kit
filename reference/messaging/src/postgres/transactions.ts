import type { Pool, PoolClient } from "pg"
import type { Transactions } from "../ports.ts"

/** Messaging's own transactions, each on one connection of `pool`. */
export const poolTransactions = (pool: Pool): Transactions<PoolClient> => ({
    transaction: async work => {
        const client = await pool.connect()
        let broken: Error | undefined
        // The pool listens on idle connections only: one lost while in use would end the process, unheard. Its query
        // fails as well, which the caller sees.
        const lost = (error: Error) => {
            broken = error
        }
        client.on("error", lost)
        try {
            await client.query("BEGIN")
            try {
                const result = await work(client)
                await client.query("COMMIT")
                return result
            } catch (error) {
                await client.query("ROLLBACK").catch((rollbackError: Error) => {
                    broken = rollbackError
                })
                throw error
            }
        } finally {
            client.off("error", lost)
            // One lost, or whose rollback failed, is dropped, not handed back to the pool mid-transaction.
            client.release(broken)
        }
    },
})
