/** The AIs a user connected over MCP (src/worker/mcp): what each may do, what each changed, and taking that back. */
import { createTally, type Tally } from "../tally";
import { Changed } from "../store";
import { draft, effectOf, traceOf, undoTrace, type Effect } from "../together";
import type { Db } from "./client";
import type { NeonStore } from "./neon-store";
import { toCents } from "../util";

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

type Work = (tally: Tally) => Promise<Record<string, unknown> | void>;
interface Outcome {
  did: Effect;
  /** What the tool said beside it. */
  result: Record<string, unknown>;
}

/** `v` without the ids of what isn't in the books yet: saving gives it new ones. */
function withoutIds<T>(v: T, made: ReadonlySet<unknown>): T {
  const drop = (_: string, x: unknown) => {
    if (made.has(x)) return undefined;
    if (!Array.isArray(x)) return x;
    const left = x.filter((y) => !made.has(y));
    return x.length && !left.length ? undefined : left;
  };
  return JSON.parse(JSON.stringify(v, drop));
}

/** Tells two outcomes apart. Of a sum only how far it moves: another change saved in between shifts a month, not what this one does. */
async function fingerprint({ did, result }: Outcome): Promise<string> {
  const by = (_: string, v: unknown) => {
    const p = v as { was?: unknown; now?: unknown } | null;
    return typeof p?.was === "number" && typeof p.now === "number" ? { ...p, was: undefined, now: undefined, by: toCents(p.now) - toCents(p.was) } : v;
  };
  const told = JSON.stringify({ ...did, balances: JSON.parse(JSON.stringify(did.balances, by)), months: JSON.parse(JSON.stringify(did.months, by)), result });
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(told)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Runs `work` on a copy of the ledger. `outcome` is what it comes to, `shown` that as the user is shown it, before it is saved. */
async function tryOut(store: NeonStore, by: AiCaller, work: Work) {
  const before = await store.store.load();
  const trial = draft(before, `${appName(by.client)}: ${by.why}`);
  const result = (await work(createTally({ store: trial, fetch: store.fetch, unknownAccounts: "keep" }))) ?? {};
  const outcome: Outcome = { did: effectOf(before, trial.now(), await store.today()), result };
  const trace = traceOf(before, trial.now());
  const made = new Set([...trace.facts, ...trace.things.flatMap((t) => (t.before ? [] : [t.after!.id]))]);
  const shown = withoutIds(outcome, made);
  const hash = await fingerprint(shown);
  return { before, changes: trial.changes, trace, outcome, shown, hash };
}

/** How long a proposal can be saved. */
export const PROPOSAL_DAYS = 7;

/** Works out what a change would do and keeps it to be saved with `saveProposal`. `id` is null when it would change nothing. */
export async function propose(store: NeonStore, by: AiCaller, input: Record<string, unknown>, work: Work): Promise<Outcome & { id: string | null }> {
  const { changes, shown, hash } = await tryOut(store, by, work);
  if (!changes.length) return { id: null, ...shown };
  await store.db.query(`delete from ai_proposals where created_at < now() - interval '${PROPOSAL_DAYS} days'`);
  const [row] = await store.db.query("insert into ai_proposals (client, tool, why, input, shown) values ($1, $2, $3, $4::jsonb, $5) returning id::text", [by.client, by.tool, by.why, JSON.stringify(input), hash]);
  return { id: row.id, ...shown };
}

/**
 * Saves what was proposed, all of it or nothing. It is worked out again first: when the books moved on and it would now do
 * something else, nothing is saved (`id` null) and the proposal becomes what it would do now. Saved twice, it is one
 * change. `id` is what `undoAiChange` takes.
 */
export function saveProposal(store: NeonStore, client: string, id: string, workOf: (tool: string, input: any) => Work): Promise<Outcome & { id: string | null; tool: string }> {
  return onLatest(async () => {
    const [p] = await store.db.query(
      `select p.tool, p.why, p.input, p.shown, p.change_id::text, c.did, c.undone_at from ai_proposals p left join ai_changes c on c.id = p.change_id
       where p.id = $1 and p.client = $2 and p.created_at > now() - interval '${PROPOSAL_DAYS} days'`,
      [id, client],
    );
    if (!p) throw new Error(`There is no such proposal, or it is more than ${PROPOSAL_DAYS} days old. Propose it again.`);
    if (p.did && !p.undone_at) return { id: p.change_id, tool: p.tool, did: p.did, result: {} };
    const { before, changes, trace, outcome, shown, hash } = await tryOut(store, { client, tool: p.tool, why: p.why }, workOf(p.tool, p.input));
    if (hash !== p.shown) {
      await store.db.query("update ai_proposals set shown = $2 where id = $1", [id, hash]);
      return { id: null, tool: p.tool, ...shown };
    }
    const change = crypto.randomUUID();
    // Two saves at once: one of them takes it, the other gets what that one saved.
    const took = await store.db.query("update ai_proposals set change_id = $2 where id = $1 and change_id is not distinct from $3::uuid returning id", [id, change, p.change_id]);
    if (!took.length) throw new Changed();
    // Kept first: a change that is saved can always be taken back.
    await store.db.query("insert into ai_changes (id, client, tool, why, did, trace) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)", [change, client, p.tool, p.why, JSON.stringify(outcome.did), JSON.stringify(trace)]);
    try {
      await store.store.apply(changes, before);
    } catch (e) {
      await store.db.transaction([
        { text: "delete from ai_changes where id = $1", params: [change] },
        { text: "update ai_proposals set change_id = $2::uuid where id = $1", params: [id, p.change_id] },
      ]);
      throw e;
    }
    return { id: change, tool: p.tool, ...outcome };
  });
}

/** What became of a proposal: null while it waits to be saved, or when it is gone. */
export async function savedAs(db: Db, client: string, id: string): Promise<{ change: string; undone: boolean } | null> {
  const [r] = await db.query("select c.id::text, c.undone_at from ai_proposals p join ai_changes c on c.id = p.change_id where p.id = $1 and p.client = $2", [id, client]);
  return r ? { change: r.id, undone: !!r.undone_at } : null;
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
