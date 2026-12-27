# Messaging: outbox, relay, bus, clock

Reference code to copy and adapt, for systems built as [`layers.md`](../../registry/docs/agents/layers.md) says, running
as a long-lived Node process on Postgres with `pg` and Drizzle. Not a library, not in the registry.

A trigger on each outbox `NOTIFY`s; the relay turns each message into one job per handler; a worker runs the jobs. Nothing
polls on a short interval.

## Where to start

- `example/`: two systems and their assembly, every piece where `layers.md` puts it. Read it first, copy none of it.
- `src/ports.ts`: what a system sees of messaging.
- `src/`: pure, and the fakes. `src/postgres/`: the implementation; `messaging.ts` puts it together.
- Reasons stand as comments at the code they explain. Keep both, or drop both.

## Adapt

- **Names**: `src/postgres/names.ts`, first of all the schema.
- **Migrations**: none are included. Generate the tables' from `src/postgres/tables.ts` and each system's own; then add
  `OUTBOX_WRITTEN_FUNCTION_SQL`, and after it `outboxWrittenTriggerSql` for each outbox, by custom migrations.
- **Logging**: none is included. Every place that needs it is marked: `grep -rn "// LOG:" src`. Without it, failures are
  silent.
- **Dead letters**: `deadLetters` must reach a person.
- **Retention**: `keepFinishedDays`, by what the messages hold.
- **Timeouts**: one per handler, by what it waits on.
- **Start and stop**: `example/main.ts`.
- **Another query builder than Drizzle**: replace `src/postgres/store.ts` and `tables.ts`; the rest is plain `pg`.

## Leave out

The clock, where nothing is scheduled: `scheduled-task.ts`, `cron.ts`, `firings.ts`, the orphaned Firings in `cleanup.ts`,
the column `slot`, `fakeClock`, `cron-parser`, and what uses them.

## Tests

`pnpm install`, then `pnpm test` for the fakes and `pnpm test:integration` for Postgres, in Docker.
`tests/contract/` runs on both: copy it along, it is what shows that an adaptation still holds.
