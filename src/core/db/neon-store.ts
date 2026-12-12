/**
 * The tally ledger on the core model (facts, judgments, things; see core.ts). Reads project the user's core;
 * every change is a new judgment (or a new fact from outside), made by you or by the step that decided.
 */
import { autoReceiptWith, type AutoOptions, type AutoResult, type OpenAIOptions, type ReceiptInput } from "../receipts";
import type { Db } from "./client";
import { rowStore } from "./store-rows";
import { settingsStore } from "./store-settings";
import { balanceStore } from "./store-balances";
import { receiptStore } from "./store-receipts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


export interface NeonStoreOptions {
  fetch?: typeof fetch;
}

/** One user's tally on Postgres: what the API, importer and pipeline call. */
export type NeonStore = ReturnType<typeof neonStore>;

export function neonStore(db: Db, opts: NeonStoreOptions = {}) {
  const f = opts.fetch;
  const rows = rowStore(db);
  const store = {
    db,
    fetch: f,
    /** True when `id` looks like a row id (uuid). */
    isId: (id: string) => UUID.test(id),
    ...rows,
    ...settingsStore(db),
    ...balanceStore(db, f),
    ...receiptStore(db, f, rows),
    autoReceipt: (ai: OpenAIOptions, input: ReceiptInput, o?: AutoOptions): Promise<AutoResult> => autoReceiptWith(store, ai, input, o),
  };
  return store;
}
