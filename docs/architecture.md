# How it works

For changing the SDK. To use it, read the [guide](guide.md).

```
bank CSV / bank API (Enable Banking) / receipt photo or email
  source per bank format           src/sources, contract in src/spec/source.ts
  facts: lines as the bank said     src/core/ingest.ts
  one pipeline of deciders          src/core/pipeline.ts, pure steps in src/core/steps
    each returns changes: new judgments (newest wins, every one can be undone)
  a store applies them              src/core/store.ts (memory), src/core/db/postgres-store.ts
  project facts + judgments + things into rows   src/core/project.ts
  reports: every number is a sum of parts       src/core/report.ts
Postgres                            src/core/db, schema in src/core/db/migrations.ts
```

- **Facts** are what the bank said. **Judgments** are decisions about them: never changed, only undone, and the newest one that stands wins. **Things** are accounts, people, rules and categories. Rows, debts and reports are computed from these three.
- Each row is a **Spend**, an **Earn** or a **Move** (its `to` says where: your own account, savings, or a person).
- What a row cost you is `myAmount` = amount × your share, rounded to whole cents once (`src/core/report.ts`). Every total adds those cents: `byCategory` plus `outsideCategories` is exactly `spending`.
- The schema is SQL text in `src/core/db/migrations.ts`, so a deploy carries it and applies it on start.

## Folders

| Folder | What's in it |
|---|---|
| `src/spec` | the Source contract (`SourceV1`) every bank reader follows |
| `src/sources` | `csv.ts` reads any bank's CSV with your column map; presets for Revolut, Wise and S-Pankki files, Alipay and WeChat Pay bills, and China Merchants Bank's PDFs |
| `src/core` | `tally.ts` (createTally), `store.ts` (Change, Store, memoryStore), rules, ingest, pipeline, report and share math, balances, debts, trips, receipts; `row-change.ts` turns a row change into judgments |
| `src/core/engine`, `src/core/parsers`, `src/core/bank` | what the model is asked and how receipts are scored; the bank files' formats; the bank API |
| `src/core/places` | where money is: with you, outside (spent or earned), or with others. `read.ts` splits each payment into parts that add up to it; `counted.ts` gives the rows every list, total and report shows from those parts |
| `src/core/steps` | pipeline steps as pure functions, loaded core in, `{ summary, changes }` out: import, rules, receipts, groups, model, recurring (value in `fx.ts`, transfers in `match.ts`, settle in `debts.ts`) |
| `src/core/ops` | what you can do with a tally besides the pipeline: rows and groups, receipts, balances, settings and rules, debts, decisions (monthly payments, the rule worth asking about, undo, Inbox suggestions). Each takes a `Ledger` (`load` + `write(changes)`) and `createTally` binds them all, so the Worker and a headless script call the same methods |
| `src/core/db` | Postgres: `postgres-store.ts` (the Store over Postgres), `core.ts` (`load`, `write(db, changes)`, `dbStore`), `neon-store.ts` (the Worker's tally: `createTally` on `dbStore(db)` plus the db handle and AI receipt reading); plus the migrations (`migrations.ts`: `0000_schema` is the whole schema, later changes are new numbered keys), their runner and backup |
| `src/worker` | `entry.ts` (createWorker: routes, email, cron), the Hono API (`api.ts` mounts one module per area in `routes/`), ingest wiring; sign-in is `src/auth.ts`, self-migrating schema |
| `src/plugins` | optional: `notion-mirror` (read-only copy to Notion) |
| `scripts` | `db-migrate.ts` and `seed-demo.ts`, run by hand with `DATABASE_URL` set |

## Reads and writes

- **Writes** (import, an answer, the pipeline) need the whole core, because deciding looks at all of it, and apply changes. Hosted Postgres bills or caps the bytes it sends and a core is a few MB, so it is read whole once and after that only the rows written since are read (`loadSince` in `src/core/db/core-store.ts`; the counts are checked, and deleted rows mean a whole read).
- **Reads** don't project the core again. `src/core/db/read-model.ts` saves the projected rows (`read_rows`) and the report (`read_state`) together with a *stamp* of the core they came from (row counts and newest times of facts, judgments and things). A read fetches the stamp first. The Worker that built the read side for that stamp answers from memory; another one reads the summary and the rows it wants; if the stamp moved (any writer, also a cron, the demo reset or hand-written SQL), it rebuilds once. `GET /api/month/:month` returns one month's rows plus every month's totals; `GET /api/ledger` reads a date range the same way and has an `ETag`: send it back in `If-None-Match` and an unchanged ledger is an empty 304.
- **Lists** the app reads on open (Inbox, balances, subscriptions, people, trips, accounts, rules, groups) are saved answers too (`read_views`, `src/worker/views.ts`), each valid for one stamp and one day (next charges and balances depend on today). A list read is one round trip.
- **Warming:** after a write from the app (in the background, `waitUntil`) and after the cron's bank import, the Worker builds the rows and every list for the new core, so opening the app after new rows came in is still a lookup.
- **Between requests** a Worker keeps the last projected core per user (`src/core/db/core.ts`): requests that arrive together share one load, and after a write only the change is read. The loaded core is shared, so nothing may change it in place (tests freeze it to check).
- The stamp starts with the package's version (`src/core/db/stamp.ts`), so each release rebuilds every saved answer once, on its next read (saved lists also expire each day).

## Many users

Every table has `owner_id` with Postgres row-level security, and each request runs as one user (`asUser` in `src/core/db/client.ts`). A new table needs both. What the database can't guard is checked in the Worker, with tests in `test/isolation.test.ts`: backups, receipt files in R2, the bank's callback and sign-ins.

## Develop

```sh
bun install
bun run typecheck     # also fails on unused imports and locals
bun run test          # vitest; database tests use PGlite in memory
bun run fallow        # dead code, duplication, complexity
```

`test/architecture.test.ts` holds the rules a check can catch: no UI, the main entry safe for browsers, judgments never updated or deleted, migrations additive, docs match the repo.
