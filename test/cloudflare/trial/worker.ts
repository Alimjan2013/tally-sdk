/**
 * A Worker with one small ledger in it, all made up. The tests in the folder above run on it, and so does trial.mjs, which
 * puts it on the real Cloudflare for a few minutes to see what a computer at home can't show.
 */
import { r2Files } from "../../../src/cloudflare/files";
import { durableHost, objectOf, type Objects, type Place } from "../../../src/cloudflare/host";
import { restore, tallyObject } from "../../../src/cloudflare/object";
import { workerHandlers } from "../../../src/cloudflare/worker";
import type { Platform, Unit } from "../../../src/server/platform";
import { contractUnit } from "../../../src/testing/host";
import type { Change } from "../../../src/core/store";
import { saveBackup } from "../../../src/sqlite/backup";
import { ledgerStore } from "../../../src/sqlite/ledger";
import { migrate } from "../../../src/sqlite/migrate";
import { EVENT, LEDGER, type Schema } from "../../../src/sqlite/schema";

export interface TrialEnv {
  LEDGERS: Objects;
  EVENTS: Objects;
  FILES: R2Bucket;
  TOKEN: string;
  PLACE?: Place;
}

/** The trial's second deploy sets this: every ledger gets one more table. */
declare const UPGRADED: boolean | undefined;
const LATER = ["create table later_idea (id text primary key)"];
const schema: Schema = typeof UPGRADED !== "undefined" && UPGRADED ? [...LEDGER, LATER] : LEDGER;

/** The trial calls its ledgers by a short name; each name is always the same made-up UUID. */
export const idOf = (name: string) => `22222222-2222-4222-8222-${[...name].map((c) => c.charCodeAt(0).toString(16)).join("").slice(-12).padStart(12, "0")}`;

const SHOPS = ["Corner shop", "Green grocer", "Bus company", "Cinema", "Bakery"];
const CATEGORIES = ["Groceries", "Groceries", "Transport", "Going out", "Groceries"];

/** `n` payments over two years, each with four judgments. */
function made(n: number): Change[] {
  return Array.from({ length: n }, (_, i): Change[] => {
    const id = crypto.randomUUID();
    const date = new Date(Date.UTC(2025, 0, 1) + Math.floor((i / n) * 729) * 86_400_000).toISOString().slice(0, 10);
    const judge = (field: string, value: string): Change => ({ op: "judge", judgment: { of: id, field, value, by: "rule", reason: "rule: made up" } });
    return [
      { op: "addFact", fact: { id, type: "bank", source: "import", externalId: `made-${i}`, account: "Main card", date, amount: -(1 + (i % 40)), currency: "EUR", data: { text: SHOPS[i % 5]! } } },
      judge("kind", "Spend"), judge("category", "Unknown"), judge("category", CATEGORIES[i % 5]!), judge("notes", "made up"),
    ];
  }).flat();
}

function unit(id: string, platform: Platform): Unit {
  // The tests every platform has to pass use UUIDs; the trial's own ledgers have names.
  if (!id.startsWith("22222222-2222-4222-8222-")) return contractUnit(id, platform);
  const { db, files, wakeAt } = platform;
  // Says which copy of the object answered, so a caller can tell that it was started anew.
  const instance = crypto.randomUUID();
  let fails = 0;
  const books = ledgerStore(db);
  const next = async () => {
    const [job] = await db.query<{ due_at: string }>("select due_at from jobs where last_ok_at is null order by due_at limit 1");
    await wakeAt(job ? new Date(job.due_at) : null);
  };
  return {
    async fetch(req) {
      const url = new URL(req.url);
      const number = (name: string, or: number) => Number(url.searchParams.get(name) ?? or);
      const answer = (o: object) => Response.json({ instance, ...o });
      switch (`${req.method} ${url.pathname}`) {
        case "POST /fill": {
          await migrate(db, schema);
          const changes = made(number("n", 100));
          for (let i = 0; i < changes.length; i += 2500) await books.store.apply(changes.slice(i, i + 2500));
          return answer({ changes: changes.length });
        }
        case "GET /ping":
          return answer({});
        case "GET /report": {
          const rows = await books.rows.list();
          return answer({ rows: rows.length, spent: rows.reduce((sum, r) => sum + (r.amountHome ?? 0), 0), months: Object.keys(await books.report()).length });
        }
        case "POST /pay":
          await books.store.apply([{ op: "addFact", fact: { id: crypto.randomUUID(), type: "bank", source: "import", account: "Main card", date: "2026-12-30", amount: -1000, currency: "EUR", data: { text: "Mistake" } } }]);
          return answer({});
        case "POST /job":
          fails = number("fails", 0);
          await db.query("insert into jobs (name, due_at) values (?, ?)", [url.searchParams.get("name") ?? "job", new Date(Date.now() + number("in", 0)).toISOString()]);
          await next();
          return answer({});
        case "GET /jobs":
          return answer({ jobs: await db.query("select name, due_at, last_ok_at from jobs order by due_at") });
        case "POST /backup":
          return answer({ key: await saveBackup(files!, id, db) });
      }
      return new Response("Not found", { status: 404 });
    },
    async wake() {
      if (fails-- > 0) throw new Error("made to fail");
      const now = new Date().toISOString();
      await db.query("update jobs set last_ok_at = ? where last_ok_at is null and due_at <= ?", [now, now]);
      await next();
    },
  };
}

const shared = {
  host: (env: TrialEnv) => durableHost(env.LEDGERS, env.EVENTS, env.PLACE),
  files: (env: TrialEnv) => r2Files(env.FILES),
  make: unit,
};
export class Ledger extends tallyObject<TrialEnv>({ ...shared, schema }) {}
export class Event extends tallyObject<TrialEnv>({ ...shared, schema: [...EVENT, LATER] }) {}

/** /<ledger>/<what the ledger answers>, and /<ledger>/operator/<what an operator does>. */
export default workerHandlers<TrialEnv>({
  ledgers: async () => [idOf("watched")],
  front: (env) => ({
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response("Not signed in", { status: 401 });
      const url = new URL(req.url);
      const [, name = "", ...rest] = url.pathname.split("/");
      const id = idOf(name);
      const object = () => objectOf(env.LEDGERS, id, env.PLACE);
      // A Worker's clock stands still while it computes and moves on with each answer from outside: this is the object's time.
      const started = Date.now();
      const timed = (body: unknown) => Response.json({ ...(body as object), ms: Date.now() - started });
      if (rest[0] !== "operator") {
        url.pathname = `/${rest.join("/")}`;
        const res = await shared.host(env).ledger(id).fetch(new Request(url, req));
        return res.ok ? timed(await res.json()) : res;
      }
      const to = url.searchParams.get("to");
      try { switch (rest[1]) {
        case "state":
          return timed(await object().state());
        case "restore":
          return timed({ undo: await restore(object, /^\d+$/.test(to!) ? new Date(Number(to)) : to!) });
        case "load": {
          const file = await shared.files(env).get(url.searchParams.get("key")!);
          return timed(await object().loadBackup(await new Response(file!.body).text(), { replace: url.searchParams.has("replace") }));
        }
      } } catch (e) {
        // Cloudflare's own error page doesn't say what it was.
        return new Response(String((e as Error).stack), { status: 500 });
      }
      return new Response("Not found", { status: 404 });
    },
    mail: async ({ from }) => (from.startsWith("stranger") ? { forward: true } : { reply: `To: ${from}\r\n\r\nSaved` }),
    async watch(ids) {
      await Promise.all(ids.map((id) => shared.host(env).ledger(id).fetch(new Request("https://ledger/fill?n=1", { method: "POST" }))));
      return { failed: [] };
    },
  }),
});
