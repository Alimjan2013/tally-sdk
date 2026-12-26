/** The AIs a user connected over MCP (src/worker/mcp): what each may do, what each changed, and taking that back. */
import { createTally, type Tally } from "../tally";
import { Changed } from "../store";
import { draft, effectOf, traceOf, undoTrace, type Effect, type Trace } from "../together";
import type { Db } from "./client";
import type { NeonStore } from "./neon-store";

/** "off": cut off, it gets nothing. */
export const AI_ACCESS = ["read", "edit", "off"] as const;
export type AiAccess = (typeof AI_ACCESS)[number];

export interface AiApp {
  /** Its id at the sign-in provider: for most, a web address of its own. */
  client: string;
  name: string;
  access: AiAccess;
  firstUsed: string;
  /** Null: allowed, but it never asked anything. */
  lastUsed: string | null;
}

export interface AiChange {
  id: string;
  at: string;
  app: string;
  /** The tool it used. */
  tool: string;
  /** In the AI's own words. */
  why: string;
  did: Effect;
  undone: string | null;
}

/** What people call them, by the address they sign in with. */
const NAMES: [RegExp, string][] = [[/(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/, "Claude"], [/(^|\.)(chatgpt\.com|openai\.com)$/, "ChatGPT"]];
/** The caller with this server's own token instead of an account's. */
export const OWN_TOKEN = "token";

export function appName(client: string): string {
  if (client === OWN_TOKEN) return "API token";
  try {
    const { hostname } = new URL(client);
    return NAMES.find(([re]) => re.test(hostname))?.[1] ?? hostname;
  } catch {
    return client.slice(0, 40);
  }
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** What this app may do. The first time it is seen it may read: that is what its user agreed to. */
export async function accessOf(db: Db, client: string): Promise<AiAccess> {
  if (client === OWN_TOKEN) return "edit";
  const [row] = await db.query("select access, last_used < now() - interval '1 hour' or last_used is null as stale from ai_apps where client = $1", [client]);
  if (row && !row.stale) return row.access;
  const [now] = await db.query("insert into ai_apps (client, last_used) values ($1, now()) on conflict (owner_id, client) do update set last_used = now() returning access", [client]);
  return now.access;
}

export async function listAiApps(db: Db): Promise<AiApp[]> {
  const rows = await db.query("select * from ai_apps order by coalesce(last_used, first_used) desc");
  return rows.map((r) => ({ client: r.client, name: appName(r.client), access: r.access, firstUsed: iso(r.first_used)!, lastUsed: iso(r.last_used) }));
}

export async function setAiAccess(db: Db, client: string, access: AiAccess): Promise<void> {
  await db.query("insert into ai_apps (client, access) values ($1, $2) on conflict (owner_id, client) do update set access = excluded.access", [client, access]);
}

export async function listAiChanges(db: Db, limit = 50): Promise<AiChange[]> {
  const rows = await db.query("select id::text, at, client, tool, why, did, undone_at from ai_changes order by at desc limit $1", [limit]);
  return rows.map((r) => ({ id: r.id, at: iso(r.at)!, app: appName(r.client), tool: r.tool, why: r.why, did: r.did, undone: iso(r.undone_at) }));
}

/** Somebody else can write in between: then it is worked out again on what is there now. */
async function onLatest<T>(work: () => Promise<T>): Promise<T> {
  for (let again = 3; ; again--)
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof Changed) || !again) throw e;
    }
}

export interface AiCaller {
  client: string;
  tool: string;
  why: string;
}

/**
 * Runs `work` on a copy of the ledger and saves all of it, or with `preview` nothing. `did` is what is different in the
 * books. `id` is what `undoAiChange` takes; null when nothing was saved.
 */
export function aiChange<T>(store: NeonStore, by: AiCaller, preview: boolean, work: (tally: Tally) => Promise<T>): Promise<{ id: string | null; did: Effect; result: T }> {
  return onLatest(async () => {
    const before = await store.store.load();
    const trial = draft(before, `${appName(by.client)}: ${by.why}`);
    const tally = createTally({ store: trial, fetch: store.fetch, unknownAccounts: "keep" });
    const result = await work(tally);
    const did = effectOf(before, trial.now(), await store.today());
    if (preview || !trial.changes.length) return { id: null, did, result };
    const id = crypto.randomUUID();
    const trace: Trace = traceOf(before, trial.now());
    // Kept first: a change that is saved can always be taken back.
    await store.db.query("insert into ai_changes (id, client, tool, why, did, trace) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)", [id, by.client, by.tool, by.why, JSON.stringify(did), JSON.stringify(trace)]);
    try {
      await store.store.apply(trial.changes, before);
    } catch (e) {
      await store.db.query("delete from ai_changes where id = $1", [id]);
      throw e;
    }
    return { id, did, result };
  });
}

/** Takes one change back, all of it. */
export function undoAiChange(store: NeonStore, id: string): Promise<Effect> {
  return onLatest(async () => {
    const [row] = await store.db.query("select trace, undone_at from ai_changes where id = $1", [id]);
    if (!row) throw new Error("No such change.");
    if (row.undone_at) throw new Error("Already undone.");
    const before = await store.store.load();
    const trial = draft(before);
    const { changes, again } = undoTrace(before, row.trace);
    await trial.apply(changes);
    const did = effectOf(before, trial.now(), await store.today());
    await store.store.apply(trial.changes, before);
    await store.db.transaction([
      { text: "update ai_changes set undone_at = now() where id = $1", params: [id] },
      // An earlier change that had said it can still be undone.
      ...[...again].map(([was, now]) => ({ text: "update ai_changes set trace = replace(trace::text, $1, $2)::jsonb where undone_at is null and trace->'said' ? $1", params: [was, now] })),
    ]);
    return did;
  });
}
