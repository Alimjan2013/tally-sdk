/**
 * The Worker's tally: `createTally` on one user's Postgres (through `dbStore`, so every module in a request
 * shares one read of the core), plus what only the Worker has: the database handle and AI receipt reading.
 */
import type { AiOptions } from "../ai";
import { namesOf } from "../mask";
import { autoReceiptWith, type AutoOptions, type AutoResult, type ReceiptInput } from "../receipts";
import { createTally } from "../tally";
import type { Db } from "./client";
import { dbStore } from "./core";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NeonStoreOptions {
  fetch?: typeof fetch;
}

/** One user's tally on Postgres: what the API, importer and pipeline call. */
export type NeonStore = ReturnType<typeof neonStore>;

export function neonStore(db: Db, opts: NeonStoreOptions = {}) {
  const store = {
    ...createTally({ store: dbStore(db), fetch: opts.fetch, unknownAccounts: "keep" }),
    db,
    fetch: opts.fetch,
    /** True when `id` looks like a row id (uuid). */
    isId: (id: string) => UUID.test(id),
    autoReceipt: (ai: AiOptions, input: ReceiptInput, o?: AutoOptions): Promise<AutoResult> => autoReceiptWith(store, { names: async () => namesOf(await store.people.list()), ...ai }, input, o),
  };
  return store;
}
