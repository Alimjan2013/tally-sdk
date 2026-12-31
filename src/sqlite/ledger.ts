/** One ledger as the server uses it: `createTally` on its database, plus what only it has: the database and AI receipt reading. */
import type { AiOptions } from "../core/ai";
import { autoReceiptWith, type AutoOptions, type AutoResult, type ReceiptInput } from "../core/receipts";
import type { GroupsIO } from "../core/store";
import { createTally } from "../core/tally";
import type { Db } from "./db";
import { migrate } from "./migrate";
import { LEDGER } from "./schema";
import { sqliteStore } from "./store";

export type LedgerStore = ReturnType<typeof ledgerStore>;

export function ledgerStore(db: Db, o: { fetch?: typeof fetch; groups?: GroupsIO } = {}) {
  const store = {
    ...createTally({ store: sqliteStore(db, o.groups), fetch: o.fetch, unknownAccounts: "keep" }),
    db,
    fetch: o.fetch,
    autoReceipt: (ai: AiOptions, input: ReceiptInput, opts?: AutoOptions): Promise<AutoResult> => autoReceiptWith(store, { names: () => store.people.names(), ...ai }, input, opts),
  };
  return store;
}

/** The same, for a database that may be new or from an older version. */
export async function openLedger(db: Db, o: Parameters<typeof ledgerStore>[1] = {}): Promise<LedgerStore> {
  await migrate(db, LEDGER);
  return ledgerStore(db, o);
}
