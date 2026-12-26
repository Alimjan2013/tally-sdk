/**
 * The Worker's reads and writes on Postgres: `load` reads one user's core once per request (all of it, or what
 * changed since this Worker last read it: core-store.ts) and projects it (view.ts); `write` applies changes through the Postgres store in
 * one transaction and forgets the cached core, so the next read sees them. Changes are the only way to write.
 */
import type { Change, Store, Version } from "../store";
import type { Core } from "../project";
import { viewOf, type Loaded } from "../view";
import type { Db } from "./client";
import { loadSince, type Stamped } from "./core-store";
import { loadedAt, postgresStore } from "./postgres-store";
import { STAMP_SQL } from "./stamp";

export type { Loaded } from "../view";

const cache = new WeakMap<Db, Promise<Loaded>>();
/** What each loaded core was read as: its stamp (read before the core, so the core is never older than it) and when. */
const reads = new WeakMap<Loaded, Stamped>();

/** The stamp of the core this Db has loaded, if it loaded one: what a read side built from it is valid for. */
export async function stampOfLoaded(db: Db): Promise<string | undefined> {
  const p = cache.get(db);
  return p && reads.get(await p)?.stamp;
}

/** Before building an answer for `stamp`: a core this Db loaded at another one is let go, so the build reads the core as it is now. */
export async function dropOther(db: Db, stamp: string): Promise<void> {
  const p = cache.get(db);
  if (p && (await stampOfLoaded(db).catch(() => undefined)) !== stamp && cache.get(db) === p) cache.delete(db);
}

/**
 * Between requests: the last core per user, to read only what changed since. Requests that arrive together share
 * one load, and a request after nothing changed costs one tiny query instead of the whole core. Few entries: a
 * core is a few MB once parsed, and a Worker has 128 MB.
 */
const shared = new Map<string, { stamp: string; p: Promise<Loaded>; /** The newest core that finished loading: never wait for another request's load to start from. */ done?: Stamped }>();
const SHARED_MAX = 3;

async function loadShared(db: Db, user: string): Promise<Loaded> {
  const [{ v }] = await db.query<{ v: string }>(STAMP_SQL);
  const hit = shared.get(user);
  if (hit && hit.stamp === v) return hit.p;
  const entry: NonNullable<typeof hit> = { stamp: v, p: loadFrom(db, hit?.done, v), done: hit?.done };
  const { p } = entry;
  shared.delete(user);
  shared.set(user, entry);
  while (shared.size > SHARED_MAX) shared.delete(shared.keys().next().value!);
  p.then((l) => void (entry.done = reads.get(l)), () => shared.get(user) === entry && shared.delete(user));
  return p;
}

async function loadFrom(db: Db, before?: Stamped, stamp?: string): Promise<Loaded> {
  const read = await loadSince(db, before, stamp);
  const l = freezeInTests(viewOf(read.core));
  reads.set(l, read);
  loadedAt(l.core, read.stamp); // the core callers get: with two people merged it isn't the one that was read
  return l;
}

/** The user's core, projected (cached for this Db until the next `write`, and between requests while unchanged). */
export function load(db: Db): Promise<Loaded> {
  let p = cache.get(db);
  if (!p) {
    p = db.user ? loadShared(db, db.user) : loadFrom(db);
    p.catch(() => cache.delete(db));
    cache.set(db, p);
  }
  return p;
}

export async function write(db: Db, changes: Change[], seen?: Core | Version): Promise<Version | void> {
  cache.delete(db);
  try {
    if (changes.length) return await postgresStore(db).apply(changes, seen);
  } finally {
    cache.delete(db);
  }
}

import { groupsIO } from "./groups";

/** The same reads and writes as a Store (for the pipeline): writes forget the cached core. */
export const dbStore = (db: Db): Store => ({ load: async () => (await load(db)).core, apply: (changes, seen) => write(db, changes, seen), groups: groupsIO(db) });

/** Tests set this (test/helpers/setup.ts): a shared core must never be changed in place, so there it can't be. */
function freezeInTests<T>(o: T): T {
  if (!(globalThis as { __tallyFreezeCore?: boolean }).__tallyFreezeCore) return o;
  const seen = new Set<unknown>();
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    for (const v of Object.values(x)) walk(v);
    Object.freeze(x);
  };
  walk(o);
  return o;
}
