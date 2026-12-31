# Server

For an HTTP API, more than one user, bank sync or receipts: the ready-made Cloudflare Worker, and the sign-in it uses, which works on any server.

## The Worker

```ts
import { createWorker } from "@is-ali/tally-sdk/worker";
import { mirrorToNotion } from "@is-ali/tally-sdk/plugins/notion-mirror"; // optional

export default createWorker({
  crons: { bankSync: "0 4,16 * * *", notionMirror: "0 2 * * 1", monthly: "0 3 1 * *" }, // the same as in wrangler.toml; any other cron does nothing
  mirror: mirrorToNotion,
  routes: (app) => app.get("/privacy", (c) => c.html("...")),    // your own pages
});
```

- `fetch` serves the JSON API at `/api`, plus `POST /import/:bank` (a statement CSV), `/bank/callback`, `/match`, `/backup(s)`, `/admin/users`, `/admin/logins`, `/admin/mirror-notion` and `/health`. The API routes are in `src/worker/routes`.
- `scheduled` runs, for each user, bank sync, the pipeline and the daily check; also the Notion copy, the monthly report and the backup.
- `email` reads receipts sent to your Email Routing address. Don't export it if you don't want mail.

`/backup(s)` and `/admin/*` reach every user's rows, so they take only the API token, never a signed-in account.

**Imports that overlap.** `POST /api/import/preview` says what a file would do before it does it. `paidWith` lists the cards that paid a wallet's bill, so lines that are also on a card's own statement can be left out; `leftOut` counts lines not read, and `missing` lists months with no bill yet.

**Bills you bring yourself each month.** From the 1st, the daily check opens a `bills_missing` notice in `GET /api/inbox` for an account whose bills for last month aren't in. A credit card's own bill is never asked for: the wallets name the card on what it bought, and what you repay beyond that is one question at the close of the month (`GET /api/places`). The notice goes when they are (`POST /api/import/finish` looks again) or when you dismiss it.

## Settings

| Name | For |
|---|---|
| `DATABASE_URL` | Postgres. Required |
| `API_TOKEN` | bearer token for scripts. A browser swaps it at `POST /api/session` for an HttpOnly cookie |
| `NEON_AUTH_URL` | accounts, through Neon Auth (or run your own: `signIn`, below) |
| `PUBLIC_ORIGIN` | the server's own address, when it sits behind another one |
| `AI_API_KEY` | the AI model: reading receipts, and the model step (what is sent: [guide](guide.md#the-loop)) |
| `AI_MODEL`, `AI_BASE_URL` | which model, and whose: OpenAI, or any provider with an OpenAI-compatible API that takes photos and JSON schemas. Name the model when you set the address. `aiProvider(env)` gives the receiver's name for a privacy page |
| `DECISIONS_MODEL` | OpenAI's decisions model, to file unknown shops. Leave it out for another provider |
| `AI_CALLS_PER_DAY`, `AI_CALLS_PER_DAY_TOTAL` | model calls for one user (100), and for everyone but the first user (500) |
| `RECEIPT_SENDERS` | the first user's own addresses for receipts by email; others use their account's verified address |
| `SHARE_ORIGINS`, `SHARE_SCANS_PER_DAY` | the shared-event page's host; receipt scans a day for all links of one owner (30) |
| `MCP_URL` | the address of the [MCP server](#an-ai-that-keeps-your-tally-mcp). Leave it out and there is none |
| `MCP_LIMIT` | how often one user's AIs may call the MCP server: Cloudflare's [rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), or anything with its `limit({ key })`. Over it they get a 429. Leave it out and there is no limit |
| `BACKUPS` | an R2 bucket for backups and receipt files |

Bank sync also needs `EB_APP_ID` and `EB_PRIVATE_KEY` from Enable Banking. `WorkerEnv` in `src/worker/entry.ts` lists every setting.

## Sign-in

The money code knows no accounts: `openPostgres(db, userId)` opens one person's tally and the database keeps people apart. So any sign-in works; `userForLogin` turns its account into an id:

```ts
import { neonDb, openPostgres, updateSchema, userForLogin } from "@is-ali/tally-sdk/postgres";

const db = neonDb(url);
await updateSchema(db);                      // once, when your server starts

const id = await userForLogin(db, account);  // { id, email?, emailVerified?, name? } from your sign-in
const tally = createTally({ store: await openPostgres(db, id) });
```

- The account's `id` decides, never its email: anyone can sign up with an address that isn't theirs.
- An account nobody has seen before gets a new, empty tally. There is no list of who may come in.
- Keep one store per person, not one for the whole server. `openPostgres(db)` without an id throws once there is more than one person.

**A tally from before it had accounts** belongs to the first user. Link your account **before** you first sign in: `linkLogin(db, accountId, OWNER_ID)`, or `POST /admin/logins {"login": "<account id>", "user": "<user id>"}` with the API token (`GET /admin/users` lists the ids; add `"email"` if your provider hasn't verified it and you mail receipts in). Signed in already and found it empty? The same call moves you over, as long as you haven't put anything in the new one.

`addUser(db, email)` makes a person ahead of time; the first account with that email, verified, opens it.

### No sign-in of your own?

`@is-ali/tally-sdk/auth` is the one the Worker uses. It needs no framework, only the web's `Request` and `Response`. `env` is `{ NEON_AUTH_URL }` for accounts, `{ API_TOKEN }` for one shared token, or both.

- `proxyAuth(env, request, "/sign-in/email")`: your route that passes sign-in, sign-out and password reset on to Neon Auth, so the cookie is your own site's. Accounts are made in Neon Auth; turn sign-up off there to keep it to people you know.
- `tokenSession(env, request)`: your route where a browser swaps the token for a cookie (POST) or ends it (DELETE).
- `whoIsCalling(env, request)`: `{ by: "session", user }`, `{ by: "token" }` or `null`. Give `user` to `userForLogin`. Call it on the server for every page and every write. It takes `{ method, url, headers }` too, where a framework gives you only the headers. When a session comes with `renew`, put each of those values on your answer as a `Set-Cookie` header: they keep someone who uses the app signed in, and without them everyone signs in again after 7 days.

**Accounts your app runs itself** (Better Auth on your own database, say): give `createWorker({ signIn: (env) => ({ … }) })`, or put `signIn` in the `env` above. It is one object, `SignIn` in `./auth`:

- `session(request)`: the account signed in with these cookies, `{ user, ledger, renew }`, or `null`. `ledger` is the id (a uuid) of the user whose tally it opens, from your own database and never from something the caller can set; it is made when it isn't there yet. Leave it out and `userForLogin` decides.
- `bearer(token)` and `issuer`, for an AI app (below): whom its token speaks for, and your OAuth server's address. Check in `bearer` that the token was made for `MCP_URL`.
- `handle(request, path)`: answers `/api/auth/*`. A write from another origin is refused before it gets here.

Throw `AuthUnavailable` when you can't tell who it is, so people get a 503 and stay signed in.

A write sent from any other origin is refused, a sibling subdomain included. For that the server must know its own address: behind a proxy, and in Next.js, set `PUBLIC_ORIGIN: "https://money.example"`. The cookies are `Secure`, so outside `localhost` you need https.

## An AI that keeps your tally (MCP)

Set `MCP_URL` to `/mcp` on your server's public address, e.g. `https://money.example/mcp`, and any MCP client can ask about a tally: compare months, find payments and subscriptions, follow net worth, see what is behind a person's balance, what waits for an answer, and why something was filed the way it was. Those tools are in `src/worker/mcp/tools.ts` and only read. The ones in `src/worker/mcp/edits.ts` change something: file payments, split bills, answer questions, settle a balance, remember a rule or a habit, add a payment or a receipt.

**Reading is what an app gets.** Its user allows changes, or cuts it off, for each app, at any time:

| Route | |
|---|---|
| `GET /api/ai` | the apps with their `access`, the last 50 changes, the habits |
| `PUT /api/ai/access {client, access}` | `read`, `edit` or `off`; works at once, also for a token given out before |
| `POST /api/ai/changes/:id/undo` | takes one change back, all of it |
| `PUT /api/ai/habits {habits}` | what every AI is told about how the books are kept |

**A file goes in through a link.** With `UPLOAD_PAGE` set to a page of your app, the `upload_link` tool gives the user `UPLOAD_PAGE#<secret>`: one import, for 30 minutes, without signing in. Your page keeps the secret in the fragment and sends it as `X-Upload-Token` to these routes on the Worker. They bring files in and tell nothing but how many of their lines are new. Only a hash of the secret is stored; cutting the app off ends its links. The import is one change of that app, with one undo.

| Route | |
|---|---|
| `GET /upload` | which app asked and what for, until when, the files tally reads |
| `POST /upload/preview {files}` | what each file is and how many lines are new; writes nothing |
| `POST /upload/statement {name, text, bank, …}` | one file in, as `POST /api/import/statement` |
| `POST /upload/finish {from}` | links what came in, and closes the link |

**A change takes two calls.** The tools that change something only propose: each works on a copy (`src/core/together.ts`), says what it would do to payments, balances and months, and gives a `proposal_id`. `save_change` with that id saves all of it or nothing. When the books moved on since, and it would now do something else (another change to the same month is fine), it saves nothing and says what it would do now. Saving twice makes one change. A proposal belongs to the app that made it and is kept for 7 days (`ai_proposals`). One undo takes back all of it, or says what rests on it by now. Each says why, and that stays with the payment. No tool links a bank, deletes an account or an original, or touches sign-in.

So a client can let the proposing tools run by themselves, as they only read, and ask its user about the two that write over something: `save_change` and `undo` (`destructiveHint`).

**Ids are short here.** An answer gives the first eight characters of an id, and a tool takes those or the full one. The REST API keeps full ids.

**A change can be a card in the chat.** Give `createWorker({ mcpChangeView })` one HTML file with its script and styles inside, and a client that knows [MCP Apps](https://modelcontextprotocol.io/extensions/apps/build) (Claude, ChatGPT) draws it for `change_payments`, `split_payments` and `answer_questions`. The page gets the tool's answer as `structuredContent` (`saved`, `proposal_id`, `currency`, `changed`); it saves with `save_change`, whose answer is alike with a `change_id`, and undoes with `undo`. The AI can save a proposal too, when its user says yes in words, so the page asks `proposal_state` (for the page only) what became of it. It is a clearer way to say yes, not a lock: an app that may change things can also save without it.

A client brings a bearer token; the app's cookie is never enough.

- `API_TOKEN`: for the first user's own scripts and clients.
- An account's access token from Neon Auth's OAuth server. Turn that on in Neon Auth, set its MCP resource to exactly `MCP_URL`, and give it your sign-in and consent pages; they reach `/oauth2/continue`, `/oauth2/consent` and `/oauth2/public-client` through `proxyAuth`. A client finds the way there from `/.well-known/oauth-protected-resource/mcp`. An account must have opened your app once before it connects. With accounts of your own it is `signIn`'s `bearer` and `issuer`.

**What the AI's company gets to see.** People, shops, amounts, dates and notes, because the questions are about them. Card, account and phone numbers, emails and addresses are left out (a long number keeps its last four characters); this goes by their shape, so an unusual one can get through. Say so on your consent page.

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

- Their queries run as the `tally_guest` Postgres role, which sees one event and nothing else.
- They can't change a cost that is the owner's bank row, remove people or rename the owner. Writes are capped per event per hour.
- `POST /share/scan` reads a receipt from up to 3 photos (4 MB each) and stores nothing. Each link has 10 scans a week unless `scansPerWeek` says otherwise (0 turns them off).

**What reaches the owner's own numbers.** Money to or from the owner stays a claim until their bank shows it. The pipeline's `groups` step links a cost or payment to the one bank row that matches exactly, puts the owner's part of the event on the rows they paid, and turns friends' repayments into Moves. A row in an event can't also be split or given to one person. Money from someone who owes you both inside and outside the event is filed only when the amount is exactly one of the two.

Serve the page on its own host, not the app's, and list it in `SHARE_ORIGINS`.
