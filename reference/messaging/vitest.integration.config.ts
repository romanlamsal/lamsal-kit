import { defineConfig } from "vitest/config"

// On a real Postgres in Docker, so apart from the default suite.
export default defineConfig({
    test: {
        include: ["tests/**/*.integration.test.ts"],
        globalSetup: ["tests/postgres/database.ts"],
        testTimeout: 60_000,
        hookTimeout: 60_000,
    },
})
