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

export type { Loaded } from "../view";

const cache = new WeakMap<Db, Promise<Loaded>>();

/** The user's core, projected (cached for this Db until the next `write`). */
export function load(db: Db): Promise<Loaded> {
  let p = cache.get(db);
  if (!p) {
    p = loadCore(db).then(viewOf);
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

/** The same reads and writes as a Store (for the pipeline): writes forget the cached core. */
export const dbStore = (db: Db): Store => ({ load: async () => (await load(db)).core, apply: (changes) => write(db, changes) });
