// Vitest global setup of the integration suite: a throwaway Postgres in Docker, its tables created as a project's
// migrations would. Each test file copies the database, so that the files run side by side.
import { execFileSync } from "node:child_process"
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api"
import { Client } from "pg"
import type { TestProject } from "vitest/node"
import { orderingOutbox, orders } from "../../example/ordering/tables.ts"
import { shipments, shippingClaims } from "../../example/shipping/tables.ts"
import { messagingJobs, OUTBOX_WRITTEN_FUNCTION_SQL, outboxWrittenTriggerSql } from "../../src/postgres/index.ts"
import { schema } from "../../src/postgres/names.ts"
import { claims, notes, outbox } from "./tables.ts"

const docker = (...args: string[]) =>
    execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

const connected = async (connectionString: string) => {
    for (let tries = 0; ; tries++) {
        const client = new Client({ connectionString })
        try {
            await client.connect()
            return client
        } catch (error) {
            if (tries === 60) {
                throw error
            }
            await new Promise(resolve => setTimeout(resolve, 500))
        }
    }
}

export default async function setup(project: TestProject) {
    const name = `messaging-reference-${process.pid}`
    docker(
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        "-p",
        "127.0.0.1::5432",
        "-e",
        "POSTGRES_PASSWORD=postgres",
        "-e",
        "POSTGRES_DB=migrated",
        "postgres:17-alpine",
    )
    const teardown = () => void docker("rm", "-f", name)
    try {
        const port = docker("port", name, "5432/tcp").split(":").at(-1)
        const databaseUri = `postgres://postgres:postgres@127.0.0.1:${port}/migrated`
        const client = await connected(databaseUri)
        const tables = {
            schema,
            messagingJobs,
            outbox,
            claims,
            notes,
            orders,
            orderingOutbox,
            shipments,
            shippingClaims,
        }
        for (const statement of [
            ...(await generateMigration(generateDrizzleJson({}), generateDrizzleJson(tables))),
            OUTBOX_WRITTEN_FUNCTION_SQL,
            outboxWrittenTriggerSql(outbox),
            outboxWrittenTriggerSql(orderingOutbox),
        ]) {
            await client.query(statement)
        }
        await client.end()
        project.provide("databaseUri", databaseUri)
    } catch (error) {
        teardown()
        throw error
    }
    return teardown
}

declare module "vitest" {
    export interface ProvidedContext {
        databaseUri: string
    }
}
