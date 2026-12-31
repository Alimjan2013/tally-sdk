/**
 * @is-ali/tally-sdk/sqlite: the store that keeps data, one ledger in one SQLite database. `Db` is all it asks of a
 * driver; ./node and ./cloudflare have one each.
 *
 *   const store = await openSqlite(nodeDb(new DatabaseSync("./my-money.sqlite")));
 *   const tally = createTally({ store });
 */
import type { Store } from "../core/store";
import type { Db } from "./db";
import { migrate } from "./migrate";
import { LEDGER } from "./schema";
import { sqliteStore } from "./store";

export { dumpLedger, loadBackup, saveBackup } from "./backup";
export { MAX_PARAMS, type Db, type SqlValue, type Statement } from "./db";

export { migrate } from "./migrate";
export { EVENT, LEDGER } from "./schema";

/** Brings the database up to date first, so it is safe to call on every start. */
export async function openSqlite(db: Db): Promise<Store> {
  await migrate(db, LEDGER);
  return sqliteStore(db);
}
