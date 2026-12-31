# How it works

For changing the SDK. To use it, read the [guide](guide.md).

```
bank CSV / bank API (Enable Banking) / receipt photo or email
  source per bank format           src/sources, contract in src/spec/source.ts
  facts: lines as the bank said     src/core/ingest.ts
  one pipeline of deciders          src/core/pipeline.ts, pure steps in src/core/steps
    each returns changes: new judgments (newest wins, every one can be undone)
  a store applies them              src/core/store.ts (memory), src/sqlite/store.ts
  project facts + judgments + things into rows   src/core/project.ts
  reports: every number is a sum of parts       src/core/report.ts
a server around it, on any platform             src/server, then src/node or src/cloudflare
```

- **Facts** are what the bank said. **Judgments** are decisions about them: never changed, only undone, and the newest one that stands wins. **Things** are accounts, people, rules and categories. Rows, debts and reports are computed from these three.
- Each row is a **Spend**, an **Earn** or a **Move** (its `to` says where: your own account, savings, or a person).
- What a row cost you is `myAmount` = amount × your share, rounded to whole cents once (`src/core/report.ts`). Every total adds those cents: `byCategory` plus `outsideCategories` is exactly `spending`.
- The tables are SQL text in `src/sqlite/schema.ts`: a list of steps, each run once when a database is opened. A change is a new step at the end that only adds.

## Folders

| Folder | What's in it |
|---|---|
| `src/spec` | the Source contract (`SourceV1`) every bank reader follows |
| `src/sources` | `csv.ts` reads any bank's CSV with your column map; presets for Revolut, Wise and S-Pankki files, Alipay and WeChat Pay bills, and China Merchants Bank's PDFs |
| `src/core` | `tally.ts` (createTally), `store.ts` (Change, Store, memoryStore), rules, ingest, pipeline, report and share math, balances, debts, trips, receipts; `row-change.ts` turns a row change into judgments |
| `src/core/engine`, `src/core/parsers`, `src/core/bank` | what the model is asked and how receipts are scored; the bank files' formats; the bank API |
| `src/core/places` | where money is: with you, outside (spent or earned), or with others. `read.ts` splits each payment into parts that add up to it; `counted.ts` gives the rows every list, total and report shows from those parts |
| `src/core/steps` | pipeline steps as pure functions, loaded core in, `{ summary, changes }` out: import, rules, receipts, groups, model, recurring (value in `fx.ts`, transfers in `match.ts`, settle in `debts.ts`) |
| `src/core/ops` | what you can do with a tally besides the pipeline: rows, receipts, balances, settings and rules, debts, decisions (monthly payments, the rule worth asking about, undo, Inbox suggestions). Each takes a `Ledger` (`load` + `write(changes)`) and `createTally` binds them all, so the server and a headless script call the same methods |
| `src/sqlite` | the store that keeps data, on any SQLite: `store.ts` (the Store), `ledger.ts` (`createTally` on it, plus receipt reading), `event.ts` (a shared event), banks, alerts, AI apps, backups, and the tables (`schema.ts`, `migrate.ts`) |
| `src/server` | the server with no platform in it: `front.ts` (who is calling), `ledger.ts` and `event.ts` (one person, one event), `jobs.ts`, `reads.ts`, `routes/`, `mcp/`. `platform.ts` is everything it asks of a platform |
| `src/node`, `src/cloudflare` | the adapters: a database, files, an alarm and one running copy for each id |
| `src/testing` | the tests every store and adapter passes |
| `src/auth.ts` | sign-in, on its own |
| `src/plugins` | optional: `notion-mirror` (read-only copy to Notion) |

Platform code loads generic code, never the other way round, and one adapter never loads another. SQL is in `src/sqlite`. `test/architecture.test.ts` checks both.

## One ledger, one database, one process

- **Each person's ledger is a database of its own**, and so is each shared event. There is no owner column and no query over several people. A friend's link opens the event's database, which has nothing of the ledger in it.
- **Only one copy of a ledger runs at a time** (`Host`). So it keeps its loaded core in memory, and its answers beside it (`src/server/reads.ts`): each is worked out once for a version of the books and a day. Every write raises `ledger.version`; the store reads the core again only when that isn't the version it has. The loaded core is shared, so nothing may change it in place.
- **`GET /api/ledger`** has an `ETag`: send it back in `If-None-Match` and an unchanged ledger is an empty 304. `GET /api/month/:month` returns one month's rows plus every month's totals.
- **An event tells its ledger when it changed**, and the ledger's `groups` step asks the event for what it needs. The ledger links bank rows; the event never sees one it wasn't given.
- **Jobs** (`src/server/jobs.ts`) are rows in the ledger's own database. The alarm only wakes it, so one that comes twice, late or not at all loses nothing.
- **What can't be guarded by the walls between databases** is checked in the code, with tests in `test/isolation.test.ts`: which ledger a sign-in opens, headers a caller may not set, file keys, the bank's way back.

## Develop

```sh
bun install
bun run typecheck     # also fails on unused imports and locals
bun run test          # vitest: SQLite in memory, and Cloudflare's own runtime for test/cloudflare
bun run fallow        # dead code, duplication, complexity
```

`test/architecture.test.ts` holds the rules a check can catch: no UI, the main entry safe for browsers, the layers, judgments never updated or deleted, new tables only added, docs match the repo.
