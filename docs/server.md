# Server

For an HTTP API, more than one person, bank sync, receipts, shared events or an AI that keeps the books. The server is made of the web's own `Request` and `Response`, and two adapters run it: `./node` on your own computer or server, `./cloudflare` on Cloudflare. The money code and the server are the same on both.

```
browser, script, AI ── front ──┬── ledger: one for each person, with a SQLite database and an alarm of its own
                               └── event: one for each shared event, the same
```

The front works out who is calling and holds no money. It passes the request to one ledger or one event, and nothing else can open that database. So no query can mix two people up, and there is none that reads everyone.

## Run it

**On your own computer or server**, in Node (22.13 or newer) or Bun:

```ts
import { openServer } from "@is-ali/tally-sdk/node";

const server = openServer("./my-money", {
  settings: { API_TOKEN: process.env.API_TOKEN },
  owner: "00000000-0000-4000-8000-000000000001", // the ledger the token opens: any UUID in small letters
});
Bun.serve({ fetch: server.fetch }); // in Node: @hono/node-server's serve(), or a route of your framework
```

Each ledger is one file in the folder, with photos and backups beside it. Only one process can have the folder open. Bank sync and backups need the server to run: what came due while it was off is done at the next start. **An app that only calls `openFolder(path).store(id)` has no jobs and no backups**; those come with `openServer`.

**On Cloudflare**, each ledger is a Durable Object: see [Cloudflare](cloudflare.md).

**Somewhere else**: give `createFront`, `createLedger` and `createEvent` from `./server` what `Platform` and `Host` ask for (`src/server/platform.ts`): a SQLite database, a place for files, an alarm, and one running copy for each id. `@is-ali/tally-sdk/testing` has the tests both adapters pass. They need no test runner of ours:

```ts
import { dbContract, filesContract, hostContract } from "@is-ali/tally-sdk/testing";
for (const c of dbContract(() => myDb())) it(c.name, c.run);
```

## What it serves

- The JSON API at `/api` (`src/server/routes`), `POST /import/:bank` (a statement CSV), `POST /match`, `/bank/callback`, `/health`, and what is described below: `/mcp`, `/upload`, `/share`.
- `front.mail(message)`: a receipt by email is read, saved and linked, and `reply` is the answer to send. `{ forward: true }` means it is not for tally.
- `front.watch(ids)`: call it once a day with the id of every ledger. One whose alarm got lost starts again. `openServer` does it by itself.
- `?demo=1` on an API address opens a made-up household that anyone may try, filled again every day.

**What a ledger does by itself**, in UTC, at a minute of its own:

| When | What |
|---|---|
| 04 and 16 | bank sync, the pipeline, and the checks behind the Inbox's notices (also when the sync changed a month's totals by a lot, and by which payments) |
| 02 | a backup, when files are kept |
| the 1st, 03 | the Notion copy, for the one ledger that has it; what one run can't finish goes on the next day |

A job that was cut off is tried again after half an hour, three times. One that failed is a notice in that person's Inbox until it works again.

**Backups.** Every night each ledger and each shared event is written to `backups/<id>/<day>.ndjson`: all of it, one row a line. Kept are the last five weeks, and the first one of each month before that. A person lists their own with `GET /api/backups`, takes one with `GET /api/backups/<day>`, and makes one now with `POST /api/backups`. `loadBackup` from `./sqlite` puts one into a new database, and refuses a file that was cut off. Originals (photos, PDFs, emails) are not in it. A backup in the same account as the data is lost with that account, so keep a copy somewhere else:

**A copy to keep.** `GET /api/copy` is everything a person has as one zip: the ledger as it is now, their shared events as of last night, and the originals. `restoreCopy` makes a working tally of it on any computer, without the server it came from:

```ts
import { readFileSync } from "node:fs";
import { openServer, restoreCopy } from "@is-ali/tally-sdk/node";

const { id } = await restoreCopy("./my-money", readFileSync("tally-2027-01-01.zip"));
const server = openServer("./my-money", { settings: { API_TOKEN: "a long secret" }, owner: id });
```

It never writes over a ledger that is there. Once someone has taken a copy, the daily check opens a `copy_due` notice in `GET /api/inbox` from the 1st of each month, until they take the next one or dismiss it.

**Imports that overlap.** `POST /api/import/preview` says what a file would do before it does it. `paidWith` lists the cards that paid a wallet's bill, so lines that are also on a card's own statement can be left out; `leftOut` counts lines not read, and `missing` lists months with no bill yet.

**Bills you bring yourself each month.** From the 1st, the daily check opens a `bills_missing` notice in `GET /api/inbox` for an account whose bills for last month aren't in. A credit card's own bill is never asked for: the wallets name the card on what it bought, and what you repay beyond that is one question at the close of the month (`GET /api/places`). The notice goes when they are (`POST /api/import/finish` looks again) or when you dismiss it.

## Settings

The `settings` of `openServer`, or of `createFront` and each ledger:

| Name | For |
|---|---|
| `API_TOKEN` | bearer token for scripts; it opens the ledger you name as `owner`, and no other. A browser swaps it at `POST /api/session` for an HttpOnly cookie. Bank sync needs it too: it signs the way back from the bank |
| `PUBLIC_ORIGIN` | the server's own address, when it sits behind another one |
| `APP_URL` | the address people open, for links in answers |
| `AI_API_KEY` | the AI model: reading receipts, and the model step (what is sent: [guide](guide.md#the-loop)) |
| `AI_MODEL`, `AI_BASE_URL` | which model, and whose: OpenAI, or any provider with an OpenAI-compatible API that takes photos and JSON schemas. Name the model when you set the address. `aiProvider(settings)` gives the receiver's name for a privacy page |
| `DECISIONS_MODEL` | OpenAI's decisions model, to file unknown shops. Leave it out for another provider |
| `AI_CALLS_PER_DAY` | AI calls one ledger may start a day (100) |
| `EB_APP_ID`, `EB_PRIVATE_KEY` | bank sync, from Enable Banking |
| `SHARE_ORIGINS`, `SHARE_SCANS_PER_DAY` | the shared-event page's host; receipt scans a day for all links of one person (30) |
| `MCP_URL` | the address of the [MCP server](#an-ai-that-keeps-your-tally-mcp). Leave it out and there is none |
| `UPLOAD_PAGE` | your page for files an AI asks for (below) |
| `PERSON_PAGE`, `PAYMENT_PAGE` | your pages of one person and one payment, up to the code or id, for an AI to link to (below) |

What needs more than a text is an option:

| Option | For |
|---|---|
| `owner` | the ledger the API token opens. Without it the token opens none |
| `signIn` | your accounts (below). Without it the token is the only way in |
| `ledgerOfSender(address)` | receipts by email: whose ledger mail from this address goes to. Answer only for an address its owner proved is theirs |
| `mayCall(who)` | how often one person's AIs may call: `false` answers 429. Cloudflare's [rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) fits |
| `mayCallAi(ledger)` | an allowance for AI calls over all ledgers together, which only you can count |
| `mirror: { ledger, run }` | the monthly copy of one ledger to Notion: `run` calls `mirrorToNotion(target, store, options)` of the notion-mirror plugin. `POST /api/mirror` runs it now |
| `mcpChangeView` | the card an AI's chat shows (below) |
| `eventOfLink(token)` | share links from before 1.0 |

Pages of your own go in front of `front.fetch`, in your own router.

## Sign-in

The money code knows no accounts, so any sign-in works. You tell the server who someone is and which ledger they open:

```ts
import { ledgerIdFor, type SignIn } from "@is-ali/tally-sdk/auth";

const signIn: SignIn = {
  async session(request) {
    const account = await myAccounts.whoIs(request.headers); // your sign-in
    return account && { user: account, ledger: await ledgerIdFor("my-app", account.id) };
  },
};
```

- `session(request)`: the account signed in with these cookies, `{ user, ledger, renew }`, or `null`. **`ledger` decides whose money it opens.** Take it from your own database, or work it out of the account's id with `ledgerIdFor`; never from an email or anything else the caller can set. A ledger nobody has opened yet is new and empty. Without `ledger` the answer is 403.
- `renew`: `Set-Cookie` values that keep someone signed in; the server puts them on its answer.
- `bearer(token)` and `issuer`, for an AI app (below): whom its token speaks for, `{ id, client, ledger }`, and your OAuth server's address. Check in `bearer` that the token was made for `MCP_URL`.
- `handle(request, path)`: answers `/api/auth/*`. A write from another origin is refused before it gets here.

Throw `AuthUnavailable` when you can't tell who it is, so people get a 503 and stay signed in.

In an app without this server, `openFolder(path).store(ledger)` opens the same ledger for `createTally`. Keep one store per person, never one for the whole app.

### No sign-in of your own?

`@is-ali/tally-sdk/auth` needs no framework, only the web's `Request` and `Response`. `env` is `{ NEON_AUTH_URL }` for accounts at Neon Auth, `{ API_TOKEN }` for one shared token, `{ signIn }` for your own, or a mix.

- `whoIsCalling(env, request)`: `{ by: "session", user, ledger }`, `{ by: "token" }` or `null`. Call it on the server for every page and every write. It takes `{ method, url, headers }` too, where a framework gives you only the headers. When a session comes with `renew`, put each of those values on your answer as a `Set-Cookie` header.
- `proxyAuth(env, request, "/sign-in/email")`: your route that passes sign-in, sign-out and password reset on to Neon Auth, so the cookie is your own site's. Accounts are made in Neon Auth; turn sign-up off there to keep it to people you know.
- `tokenSession(env, request)`: your route where a browser swaps the token for a cookie (POST) or ends it (DELETE).
- `neonAuth(env)`: Neon Auth as a `SignIn`. It names no ledger, so wrap its `session` to add yours.

A write sent from any other origin is refused, a sibling subdomain included. For that the server must know its own address: behind a proxy, and in Next.js, set `PUBLIC_ORIGIN: "https://money.example"`. The cookies are `Secure`, so outside `localhost` you need https.

## An AI that keeps your tally (MCP)

Set `MCP_URL` to `/mcp` on your server's public address, e.g. `https://money.example/mcp`, and any MCP client can ask about a tally: compare months, find payments and subscriptions, follow net worth, see what is behind a person's balance, what waits for an answer, and why something was filed the way it was. Those tools are in `src/server/mcp/tools.ts` and only read. The ones in `src/server/mcp/edits.ts` change something: file payments, split bills, answer questions, settle a balance, remember a rule for a shop, add a payment or a receipt.

**Reading is what an app gets.** Its user allows changes, or cuts it off, for each app, at any time:

| Route | |
|---|---|
| `GET /api/ai` | the apps with their `access` and the last 50 changes |
| `PUT /api/ai/access {client, access}` | `read`, `edit` or `off`; works at once, also for a token given out before |
| `POST /api/ai/changes/:id/undo` | takes one change back, all of it |

**A file goes in through a link.** With `UPLOAD_PAGE` set to a page of your app, the `upload_link` tool gives the user `UPLOAD_PAGE#<secret>`: one import, for 30 minutes, without signing in. Your page keeps the secret in the fragment and sends it as `X-Upload-Token` to these routes. They bring files in and tell nothing but how many of their lines are new. Only a hash of the secret is stored; cutting the app off ends its links. The import is one change of that app, with one undo.

| Route | |
|---|---|
| `GET /upload` | which app asked and what for, until when, the files tally reads |
| `POST /upload/preview {files}` | what each file is and how many lines are new; writes nothing |
| `POST /upload/statement {name, text, bank, …}` | one file in, as `POST /api/import/statement` |
| `POST /upload/finish {from}` | links what came in, and closes the link |

**A change takes two calls.** The tools that change something only propose: each works on a copy (`src/core/together.ts`), says what it would do to payments, balances and months, and gives a `proposal_id`. `save_change` with that id saves all of it or nothing. When the books moved on since, and it would now do something else (another change to the same month is fine), it saves nothing and says what it would do now. Saving twice makes one change. A proposal belongs to the app that made it and is kept for 7 days (`ai_proposals`). One undo takes back all of it, or says what rests on it by now. Each says why, and that stays with the payment. No tool links a bank, deletes an account or an original, or touches sign-in.

So a client can let the proposing tools run by themselves, as they only read, and ask its user about the two that write over something: `save_change` and `undo` (`destructiveHint`).

**Ids are short here.** An answer gives the first eight characters of an id, and a tool takes those or the full one. The REST API keeps full ids.

**A change can be a card in the chat.** Give the option `mcpChangeView` one HTML file with its script and styles inside, and a client that knows [MCP Apps](https://modelcontextprotocol.io/extensions/apps/build) (Claude, ChatGPT) draws it for `change_payments`, `split_payments` and `answer_questions`. The page gets the tool's answer as `structuredContent` (`saved`, `proposal_id`, `currency`, `changed`); it saves with `save_change`, whose answer is alike with a `change_id`, and undoes with `undo`. The AI can save a proposal too, when its user says yes in words, so the page asks `proposal_state` (for the page only) what became of it. It is a clearer way to say yes, not a lock: an app that may change things can also save without it.

A client brings a bearer token; the app's cookie is never enough.

- `API_TOKEN`: for the `owner`'s own scripts and clients.
- An access token from your accounts' OAuth server: `signIn`'s `bearer` says whose it is, and `issuer` tells a client where to sign in, through `/.well-known/oauth-protected-resource/mcp`. The server needs a sign-in and a consent page of yours.

**What the AI's company gets to see.** Shops, amounts, dates and notes, because the questions are about them. People's names are left out: each person has a code ("Person-BCDFGH", `personCode(id)`), the same in every answer, and a tool takes the code or a name the user types. With `PERSON_PAGE` and `PAYMENT_PAGE` set, answers link to your own pages (`PERSON_PAGE` + code, `PAYMENT_PAGE` + the first eight characters of the id), so the user can see there who is meant; your pages have to find both. Card, account and phone numbers, emails and addresses are left out too (a long number keeps its last four characters).

This goes by the list of people and by shapes, so a name tally has never met, a given name alone in Chinese, a nickname or an unusual address can get through. What the user types to the AI is theirs to say, and an answer about a name they typed ties it to its code. The change card gets codes as well: what it shows passes through the AI's company. Say so on your consent page.

## Shared events

Friends can add their own costs and payments to an event by link, with no account.

**Owner, signed in**

| Route | |
|---|---|
| `POST /api/events/:id/group {ownerName, count}` | starts it, with placeholder people |
| `POST /api/events/:id/links {days?, scansPerWeek?}` | returns a link secret, once; only its hash is stored |
| `DELETE /api/events/:id/links` | turns every link off |
| `POST` / `DELETE /api/events/:id/lock` | makes the page read-only, or opens it again |
| `/api/events/:id/members`, `/costs`, `/payments` | people, costs and payments |
| `POST /api/events/:id/costs {factId, split}`, `PUT .../costs/:cid/row`, `PUT .../payments/:pid/row` | pick the bank row by hand |

**Guests** call `/share` with the secret in the `X-Share-Token` header; keep it in the page's URL fragment, so it never lands in a log.

- A link opens that event's own database, which holds nothing of the owner's ledger.
- The secret starts with the event's id. Links made before 1.0 don't: `eventOfLink` can answer for those.
- They can't change a cost that is the owner's bank row, remove people or rename the owner. Writes are capped per event per hour.
- `POST /share/scan` reads a receipt from up to 3 photos (4 MB each) and stores nothing. Each link has 10 scans a week unless `scansPerWeek` says otherwise (0 turns them off).

**What reaches the owner's own numbers.** Money to or from the owner stays a claim until their bank shows it. The pipeline's `groups` step links a cost or payment to the one bank row that matches exactly, puts the owner's part of the event on the rows they paid, and turns friends' repayments into Moves. A row in an event can't also be split or given to one person. Money from someone who owes you both inside and outside the event is filed only when the amount is exactly one of the two.

Serve the page on its own host, not the app's, and list it in `SHARE_ORIGINS`.
