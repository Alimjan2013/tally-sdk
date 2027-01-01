# Upgrading

# From 2.x to 3.0

There is one set of rules. Habits in free text, which only connected AIs read while tally filed by its rules, are gone.

| Gone or changed | Now |
|---|---|
| `tally.habits`, `PUT /api/ai/habits`, `habits` in `GET /api/ai` | make a rule for each shop a habit is about: `rules.save` |
| `add_habits` and `remove_habits` of the MCP tool `remember`, `habits` in `setup` | `shop_rules`, which also takes a `shop` by name when it has no payment yet |
| `setup` of the MCP server gave the shop rules and the notes of events; `all_rules` | rules only with `rules: true`, no event notes: tally has filed by them already |
| `merchantKey("Domainshop#4711")` was empty | `domainshop`, so a shop that glues an order number to its name can have a rule |

Saved habits stay in the store, unread. Turn them into rules before you upgrade, or read them with 2.x.

# From 1.x to 2.0

What you owe a bank is a balance now, and nobody is asked about a card at the end of a month.

| Gone or changed | Now |
|---|---|
| `card` on a question of `places.list()` (`GET /api/places`) | no such questions. Show `summary.unknown` and let people give the number with `balances.owe` (`POST /api/balances/owed`, taken back with `/owed/undo`) |
| the answer `unseen` for a repayment | still read: the repayment is a move, as if you had answered `mine`. Use `missed` of `balances.owe` for what no bill showed |
| `AccountKind` was `cash`, `savings`, `invested` | also `owed`: a bank you owe, below 0. Leave it out where you list money people have |
| `summary.missing` | also names banks you owe and accounts fed by files that have no number yet; `summary.unknown` says which is which |
| paying off a card on an Alipay or WeChat bill was left out | comes in as a move. It changes no spending |

No stored data has to change.

# From 0.x to 1.0

1.0 keeps the books in SQLite, one database for each person, and runs anywhere. Postgres and the ready-made Worker are gone. The money code (`createTally`, rules, reports) and the answers of the JSON API are what they were in 0.31.

If you only use `createTally` with `memoryStore`, `csv` or your own store, there is nothing to do.

- [Same name, other meaning](#same-name-other-meaning): read this first, nothing fails loudly here
- [What to replace](#what-to-replace) · [Routes](#routes) · [Settings](#settings)
- [Move your data](#move-your-data) · [What people notice](#what-people-notice)

## Same name, other meaning

These still compile or still answer, and do something else.

| | 0.31 | 1.0 |
|---|---|---|
| `API_TOKEN` | the operator: the first user's tally, and everyone's backups and logins | opens one ledger, the one you name as `owner`. Without `owner` it opens none |
| `signIn` | `(env) => SignIn`, for `createWorker` | the `SignIn` object itself, for `openServer` or `createFront` |
| `session().ledger` | optional: left out, `userForLogin` decided | without it that account gets a 403 |
| `NEON_AUTH_URL` | enough to have accounts | not read by the server: pass `signIn`, for example `neonAuth(env)` with a `ledger` added |
| `AI_CALLS_PER_DAY` | for one user | for one ledger, with the scans friends make by its links |
| `mirrorToNotion(target, x, options)` | `x` is a database | `x` is a `Store` |
| backups | one file with every user's rows | one file for each ledger and each shared event |
| `kept` in a report | since 0.19: income minus spending. Before that, savings and money paid for others changed it | the same as in 0.19 |

## What to replace

| Gone | Now |
|---|---|
| `./postgres`: `openPostgres(pgliteDb(pg))` | `./node`: `openFolder(path).store(id)` |
| `openPostgres(neonDb(url), id)` | the same, or `./cloudflare`. No Postgres is built in; a store of your own needs `load` and `apply` |
| `updateSchema`, `{ migrate: false }` | nothing: each database is brought up to date when it is opened |
| `OWNER_ID` | your own constant. It was `00000000-0000-4000-8000-000000000001`; keep that id if you kept receipt files, their keys carry it |
| `userForLogin`, `addUser`, `findUser`, `linkLogin` | no list of users in the SDK: `signIn` names the ledger. `ledgerIdFor(app, accountId)` works one out |
| `./worker`: `createWorker(options)` | `openServer(path, options)` from `./node`, or [Cloudflare](cloudflare.md) |
| `createWorker({ routes })` | your own router, in front of `front.fetch` |
| `createWorker({ crons })` | each ledger wakes itself. On Cloudflare one cron a day is left, for `front.watch` |
| `createWorker({ mirror: mirrorToNotion })` | `mirror: { ledger, run: (store, o) => mirrorToNotion(target, store, o) }`; it copies that one ledger |
| `aiAsker`, `aiProvider` from `./worker` | the same from `./server` |
| the monthly report cron | `GET /api/month/:month`, worked out when asked |

## Routes

| Gone | Now |
|---|---|
| `POST /backup`, `GET /backups`, `GET /backups/…` | `POST /api/backups`, `GET /api/backups`, `GET /api/backups/<day>`: your own ledger's, for the account that opens it |
| `POST /admin/mirror-notion` | `POST /api/mirror` |
| `GET /admin/users`, `POST /admin/logins` | none: who opens which ledger is yours to keep |

## Settings

| Gone | Now |
|---|---|
| `DATABASE_URL`, the `BACKUPS` bucket | the adapter's database and files |
| `RECEIPT_SENDERS` | the option `ledgerOfSender(address)` |
| `FORWARD_TO` | `front.mail` answers `{ forward: true }`; the adapter passes it on |
| `MCP_LIMIT` | the option `mayCall(who)` |
| `AI_CALLS_PER_DAY_TOTAL` | the option `mayCallAi(ledger)` |
| `NOTION_TOKEN` and the other Notion settings | your own, handed to `mirrorToNotion` |

## Move your data

Install both versions side by side, copy each person once, and compare a few months before you switch. This copies payments, receipts, balances, accounts, people, rules and every decision with its undo:

```jsonc
"dependencies": {
  "@is-ali/tally-sdk": "github:Alimjan2013/tally-sdk#v1.0.0",
  "tally-old": "github:Alimjan2013/tally-sdk#v0.31.0"
}
```

```ts
import type { Change } from "@is-ali/tally-sdk";
import { openFolder } from "@is-ali/tally-sdk/node";
import { neonDb, openPostgres } from "tally-old/postgres";

const id = "00000000-0000-4000-8000-000000000001"; // one user's id, which stays their ledger's id
const old = await (await openPostgres(neonDb(process.env.DATABASE_URL!), id)).load();

const changes: Change[] = [
  ...old.things.map((thing): Change => ({ op: "putThing", thing })),
  ...old.facts.map((fact): Change => ({ op: "addFact", fact })),
  ...old.judgments.flatMap(({ subjectType, subjectId, undone, ...j }): Change[] => [{ op: "judge", judgment: { ...j, subject: subjectType, of: subjectId } }, ...(undone ? [{ op: "undoJudgment" as const, id: j.id }] : [])]),
];
const folder = openFolder("./my-money");
await (await folder.store(id)).apply(changes); // all of it or nothing; run it on an empty ledger
await folder.close();
```

- The time of an old decision becomes the time of the copy. Their order stays.
- Not copied: bank links (connect the banks again), shared events, the list of AI apps and their changes, notices.
- Loading a whole tally from hosted Postgres sends a few MB. Copy once, not in a loop.
- Keep the old database until you have compared. This copy goes one way: what is written after the switch isn't in the old database, unless you write a way back yourself.

## What people notice

- **Links to shared events and upload links stop opening**, because a link now carries the id of what it opens. Send new ones, or answer for the old ones with `eventOfLink`.
- Everyone signs in again if you change who runs the accounts. AI apps connect again.
- An app that opened a tally right after sign-up now gets a 403 until `signIn` gives that account a ledger.
