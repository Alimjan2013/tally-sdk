import { DatabaseSync } from "node:sqlite";
import { nodeDb } from "../../src/node/db";
import type { Db } from "../../src/sqlite/db";
import { ledgerStore, type LedgerStore } from "../../src/sqlite/ledger";
import { migrate } from "../../src/sqlite/migrate";
import { LEDGER } from "../../src/sqlite/schema";
import { tellTally } from "./know";

/** A database in memory, with nothing in it. */
export const emptyDb = (): Db => nodeDb(new DatabaseSync(":memory:"));

const stores = new WeakMap<Db, LedgerStore>();
/** The ledger in this database: the same store every time, as a running ledger has one. With options it is a new one. */
export const storeOf = (db: Db, o?: Parameters<typeof ledgerStore>[1]): LedgerStore => (o ? ledgerStore(db, o) : null) ?? stores.get(db) ?? stores.set(db, ledgerStore(db)).get(db)!;

/** A ledger's database in memory. It is the test household's (made-up): its rules, accounts and categories, told to tally as data. */
export async function testDb(o: { empty?: boolean } = {}): Promise<Db> {
  const db = emptyDb();
  await migrate(db, LEDGER);
  if (!o.empty) await tellTally(storeOf(db), { employer: "example employer", kitty: { account: "Everyday", pocket: "Kitty" } });
  return db;
}
