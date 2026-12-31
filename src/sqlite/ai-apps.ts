/** The AIs a user connected over MCP (src/server/mcp): what each may do, what each changed, and taking that back. */
import { createTally, type Tally } from "../core/tally";
import { Changed } from "../core/store";
import { draft, effectOf, traceOf, undoTrace, type Effect } from "../core/together";
import { json, now, parsed, type Db } from "./db";
import type { LedgerStore } from "./ledger";
import { toCents } from "../core/util";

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

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** What this app may do. The first time it is seen it may read: that is what its user agreed to. */
export async function accessOf(db: Db, client: string): Promise<AiAccess> {
  if (client === OWN_TOKEN) return "edit";
  const [row] = await db.query("select access, last_used from ai_apps where client = ?", [client]);
  if (row?.last_used > ago(HOUR)) return row.access;
  const at = now();
  const [seen] = await db.query("insert into ai_apps (client, access, first_used, last_used) values (?, 'read', ?, ?) on conflict (client) do update set last_used = excluded.last_used returning access", [client, at, at]);
  return seen.access;
}

export async function listAiApps(db: Db): Promise<AiApp[]> {
  const rows = await db.query("select * from ai_apps order by coalesce(last_used, first_used) desc");
  return rows.map((r) => ({ client: r.client, name: appName(r.client), access: r.access, firstUsed: r.first_used, lastUsed: r.last_used }));
}

export async function setAiAccess(db: Db, client: string, access: AiAccess): Promise<void> {
  await db.query("insert into ai_apps (client, access, first_used) values (?, ?, ?) on conflict (client) do update set access = excluded.access", [client, access, now()]);
}

export async function listAiChanges(db: Db, limit = 50): Promise<AiChange[]> {
  const rows = await db.query("select id, at, client, tool, why, did, undone_at from ai_changes order by at desc, rowid desc limit ?", [limit]);
  return rows.map((r) => ({ id: r.id, at: r.at, app: appName(r.client), tool: r.tool, why: r.why, did: parsed(r.did), undone: r.undone_at }));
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
async function tryOut(store: LedgerStore, by: AiCaller, work: Work) {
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
export async function propose(store: LedgerStore, by: AiCaller, input: Record<string, unknown>, work: Work): Promise<Outcome & { id: string | null }> {
  const { changes, shown, hash } = await tryOut(store, by, work);
  if (!changes.length) return { id: null, ...shown };
  const id = crypto.randomUUID();
  await store.db.batch([
    { text: "delete from ai_proposals where created_at < ?", params: [ago(PROPOSAL_DAYS * 24 * HOUR)] },
    { text: "insert into ai_proposals (id, client, tool, why, input, shown, created_at) values (?, ?, ?, ?, ?, ?, ?)", params: [id, by.client, by.tool, by.why, json(input), hash, now()] },
  ]);
  return { id, ...shown };
}

/**
 * Saves what was proposed, all of it or nothing. It is worked out again first: when the books moved on and it would now do
 * something else, nothing is saved (`id` null) and the proposal becomes what it would do now. Saved twice, it is one
 * change. `id` is what `undoAiChange` takes.
 */
export function saveProposal(store: LedgerStore, client: string, id: string, workOf: (tool: string, input: any) => Work): Promise<Outcome & { id: string | null; tool: string }> {
  return onLatest(async () => {
    const [p] = await store.db.query(
      `select p.tool, p.why, p.input, p.shown, p.change_id, c.did, c.undone_at from ai_proposals p left join ai_changes c on c.id = p.change_id
       where p.id = ? and p.client = ? and p.created_at > ?`,
      [id, client, ago(PROPOSAL_DAYS * 24 * HOUR)],
    );
    if (!p) throw new Error(`There is no such proposal, or it is more than ${PROPOSAL_DAYS} days old. Propose it again.`);
    if (p.did && !p.undone_at) return { id: p.change_id, tool: p.tool, did: parsed(p.did), result: {} };
    const { before, changes, trace, outcome, shown, hash } = await tryOut(store, { client, tool: p.tool, why: p.why }, workOf(p.tool, parsed(p.input)));
    if (hash !== p.shown) {
      await store.db.query("update ai_proposals set shown = ? where id = ?", [hash, id]);
      return { id: null, tool: p.tool, ...shown };
    }
    const change = crypto.randomUUID();
    // Two saves at once: one of them takes it, the other gets what that one saved.
    const took = await store.db.query("update ai_proposals set change_id = ? where id = ? and change_id is ? returning id", [change, id, p.change_id]);
    if (!took.length) throw new Changed();
    // Kept first: a change that is saved can always be taken back.
    await store.db.query("insert into ai_changes (id, client, tool, why, did, trace, at) values (?, ?, ?, ?, ?, ?, ?)", [change, client, p.tool, p.why, json(outcome.did), json(trace), now()]);
    try {
      await store.store.apply(changes, before);
    } catch (e) {
      await store.db.batch([
        { text: "delete from ai_changes where id = ?", params: [change] },
        { text: "update ai_proposals set change_id = ? where id = ?", params: [p.change_id, id] },
      ]);
      throw e;
    }
    return { id: change, tool: p.tool, ...outcome };
  });
}

/** What became of a proposal: null while it waits to be saved, or when it is gone. */
export async function savedAs(db: Db, client: string, id: string): Promise<{ change: string; undone: boolean } | null> {
  const [r] = await db.query("select c.id, c.undone_at from ai_proposals p join ai_changes c on c.id = p.change_id where p.id = ? and p.client = ?", [id, client]);
  return r ? { change: r.id, undone: !!r.undone_at } : null;
}

/** Takes one change back, all of it. */
export function undoAiChange(store: LedgerStore, id: string): Promise<Effect> {
  return onLatest(async () => {
    const [row] = await store.db.query("select trace, undone_at from ai_changes where id = ?", [id]);
    if (!row) throw new Error("No such change.");
    if (row.undone_at) throw new Error("Already undone.");
    const before = await store.store.load();
    const trial = draft(before);
    const { changes, again } = undoTrace(before, parsed(row.trace));
    await trial.apply(changes);
    const did = effectOf(before, trial.now(), await store.today());
    await store.store.apply(trial.changes, before);
    await store.db.batch([
      { text: "update ai_changes set undone_at = ? where id = ?", params: [now(), id] },
      // An earlier change that had said it can still be undone.
      ...[...again].map(([was, to]) => ({ text: "update ai_changes set trace = replace(trace, ?, ?) where undone_at is null and instr(trace, ?) > 0", params: [was, to, was] })),
    ]);
    return did;
  });
}
