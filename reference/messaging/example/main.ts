import { assemble } from "./assembly.ts"

const connectionString = process.env["DATABASE_URI"]
if (!connectionString) {
    throw new Error("DATABASE_URI is not set")
}
const app = assemble(connectionString)

// Not awaited: the process serves without the database, and messages wait in their outboxes.
void app.start()

// Without this, a deploy leaves the jobs it interrupts waiting for their timeout.
process.once("SIGTERM", () => void app.stop().then(() => process.exit(0)))
