/**
 * @is-ali/tally-sdk/postgres: the store that keeps data. Neon in a Worker (`neonDb(url)`), or PGlite (Postgres
 * in a local folder or in memory) in Node and Bun (`pgliteDb(pg)`).
 *
 *   const store = await openPostgres(pgliteDb(new PGlite("./my-money")));
 */
import { asUser, OWNER_ID, type Db } from "./core/db/client";
import { applyMigrations } from "./core/db/migrate";
import { MIGRATIONS } from "./core/db/migrations";
import { postgresStore } from "./core/db/postgres-store";
import type { Store } from "./core/store";

export { neonDb, pgliteDb, type Db } from "./core/db/client";

/**
 * A store on this database, for one user (row-level security scopes every read and write to them; the
 * default is the first user). Brings the schema up to date first, so it is safe to call on every start.
 */
export async function openPostgres(db: Db, userId: string = OWNER_ID): Promise<Store> {
  await applyMigrations(db, MIGRATIONS);
  return postgresStore(asUser(db, userId));
}
