/**
 * The Worker's reads and writes on Postgres: `load` reads one user's whole core once per request (it is small:
 * a few thousand judgments) and projects it (view.ts); `write` applies changes through the Postgres store in
 * one transaction and forgets the cached core, so the next read sees them. Changes are the only way to write.
 */
import type { Change, Store } from "../store";
import { viewOf, type Loaded } from "../view";
import type { Db } from "./client";
import { loadCore } from "./core-store";
import { postgresStore } from "./postgres-store";
import { STAMP_SQL } from "./stamp";

export type { Loaded } from "../view";

const cache = new WeakMap<Db, Promise<Loaded>>();
/** The stamp each loaded core was read at (read before the core, so the core is never older than it). */
const stamps = new WeakMap<Loaded, string>();
const stamped = (stamp: string) => (l: Loaded) => (stamps.set(l, stamp), l);

/** The stamp of the core this Db has loaded, if it loaded one: what a read side built from it is valid for. */
export async function stampOfLoaded(db: Db): Promise<string | undefined> {
  const p = cache.get(db);
  return p && stamps.get(await p);
}

/**
 * Between requests: the last core per user, kept while its stamp (stamp.ts) still matches. Requests that
 * arrive together share one load, and a request after nothing changed costs one tiny query instead of the
 * whole core. Few entries: a core is a few MB once parsed, and a Worker has 128 MB.
 */
const shared = new Map<string, { stamp: string; p: Promise<Loaded> }>();
const SHARED_MAX = 3;

async function loadShared(db: Db, user: string): Promise<Loaded> {
  const [{ v }] = await db.query<{ v: string }>(STAMP_SQL);
  const hit = shared.get(user);
  if (hit && hit.stamp === v) return hit.p;
  const p = loadCore(db).then(viewOf).then(stamped(v)).then(freezeInTests);
  shared.delete(user);
  shared.set(user, { stamp: v, p });
  while (shared.size > SHARED_MAX) shared.delete(shared.keys().next().value!);
  p.catch(() => shared.get(user)?.p === p && shared.delete(user));
  return p;
}

async function loadStamped(db: Db): Promise<Loaded> {
  const [{ v }] = await db.query<{ v: string }>(STAMP_SQL);
  return loadCore(db).then(viewOf).then(stamped(v));
}

/** The user's core, projected (cached for this Db until the next `write`, and between requests while unchanged). */
export function load(db: Db): Promise<Loaded> {
  let p = cache.get(db);
  if (!p) {
    p = db.user ? loadShared(db, db.user) : loadStamped(db);
    p.catch(() => cache.delete(db));
    cache.set(db, p);
  }
  return p;
}

export async function write(db: Db, changes: Change[]): Promise<void> {
  cache.delete(db);
  if (changes.length) await postgresStore(db).apply(changes);
  cache.delete(db);
}

import { groupsIO } from "./groups";

/** The same reads and writes as a Store (for the pipeline): writes forget the cached core. */
export const dbStore = (db: Db): Store => ({ load: async () => (await load(db)).core, apply: (changes) => write(db, changes), groups: groupsIO(db) });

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
