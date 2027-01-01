# Cloudflare

Each ledger is a Durable Object with its own SQLite database and alarm, and so is each shared event. Photos, emails and backups are in R2. Durable Objects with SQLite also run on Cloudflare's free plan, within its daily limits.

## Set it up

`worker.ts`:

```ts
import { onCloudflare, type Bindings } from "@is-ali/tally-sdk/cloudflare";

interface Env extends Bindings {
  API_TOKEN: string;
}

const OWNER = "00000000-0000-4000-8000-000000000001"; // your ledger: any UUID in small letters

const tally = onCloudflare<Env>((env) => ({
  settings: { API_TOKEN: env.API_TOKEN },
  owner: OWNER,
  ledgers: async () => [OWNER],
  place: "eu",
}));

export class Ledger extends tally.Ledger {}
export class Event extends tally.Event {}
export default tally.worker;
```

`wrangler.jsonc`:

```jsonc
{
  "name": "my-money",
  "main": "worker.ts",
  "compatibility_date": "2026-12-01",
  "durable_objects": {
    "bindings": [
      { "name": "LEDGERS", "class_name": "Ledger" },
      { "name": "EVENTS", "class_name": "Event" }
    ]
  },
  "exports": {
    "Ledger": { "type": "durable-object", "storage": "sqlite" },
    "Event": { "type": "durable-object", "storage": "sqlite" }
  },
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "my-money" }],
  "triggers": { "crons": ["0 6 * * *"] }
}
```

```sh
npx wrangler r2 bucket create my-money
npx wrangler deploy
npx wrangler secret put API_TOKEN
```

The names of the bindings are fixed. Without `FILES`, photos and backups aren't kept. The Worker's entry may export only handlers and classes, so keep `OWNER` and the like to itself.

**`place` is for good.** `"eu"` keeps each ledger in the European Union. The same id in another place is another, empty ledger, so choose before the first one is made. On your own computer it does nothing.

The other options are those of the [server](server.md#settings), `signIn` among them. The function is called once for each running copy, with `env`. So `signIn` is shared by many requests: make anything that holds on to a request or a connection, such as Better Auth on D1, inside each of its calls. Otherwise a request can hang. For pages of your own, answer those yourself and pass the rest to `tally.worker.fetch(request, env)`.

`forwardTo` is where [Email Routing](https://developers.cloudflare.com/email-routing/) sends mail that is no receipt; without it, that mail is refused.

## The daily cron

Ledgers wake themselves, for bank sync, checks and backups. The cron asks every id that `ledgers()` returns to plan its next alarm again, in case one got lost. With accounts, return all their ledger ids from your own database. If a ledger doesn't answer, the cron fails and names it, so set a notification for failed crons.

A wake that fails is tried again after 15 minutes.

## Going back

**A mistake in the last 30 days**: Cloudflare can take one ledger back.

```ts
import { objectOf, restore } from "@is-ali/tally-sdk/cloudflare";

const ledger = () => objectOf(env.LEDGERS, id, "eu");
const undo = await restore(ledger, new Date("2026-12-30T09:00:00Z")); // or a bookmark
```

It returns the bookmark that undoes it. A ledger's first moments can't be reached, nor can a ledger made moments ago go back at all: `restore` then throws and changes nothing. Cloudflare keeps no history on your own computer.

**Older, or into another ledger**: put in one of the nightly backups.

```ts
const file = await env.FILES!.get(`backups/${id}/2026-12-01.ndjson`);
await ledger().loadBackup(await file!.text(), { replace: true });
```

All of it goes in or none. Without `replace`, a ledger that has data is refused. A shared event goes back the same way, with `env.EVENTS`.

Nobody can reach these from outside: they are calls in your own Worker's code. If you give them a route, let only yourself in:

```ts
import { whoIsCalling } from "@is-ali/tally-sdk/auth";

if ((await whoIsCalling(env, request))?.by !== "token") return new Response("Not found", { status: 404 });
```

Backups are in the same account as the ledgers. Keep a copy somewhere else too: `GET /api/copy` ([server](server.md#what-it-serves)).

## New versions

A ledger brings its tables up to date before its first request, and notes the bookmark from just before: `(await ledger().state()).beforeUpgrade`. An older version of this package refuses a ledger with newer tables, so after an upgrade that changed them, go back to that bookmark before you deploy the old version. What was written since is lost.

Durable Objects may run the old code for up to [five minutes](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) after a deploy.

## Try it on the real thing

`node test/cloudflare/trial/trial.mjs` puts a made-up ledger on your account, measures it, and deletes it again.
