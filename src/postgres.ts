/**
 * @is-ali/tally-sdk/postgres: the store that keeps data. Neon in a Worker (`neonDb(url)`), or PGlite (Postgres
 * in a local folder or in memory) in Node and Bun (`pgliteDb(pg)`).
 *
 *   const store = await openPostgres(pgliteDb(new PGlite("./my-money")));
 */
import { asUser, DEMO_ID, OWNER_ID, type Db } from "./core/db/client";
import { applyMigrations, checkMigrations } from "./core/db/migrate";
import { MIGRATIONS } from "./core/db/migrations";
import { postgresStore } from "./core/db/postgres-store";
import type { Store } from "./core/store";

export { neonDb, pgliteDb, type Db } from "./core/db/client";
/** Several people in one database: from whoever you signed in to the id openPostgres takes. */
export { OWNER_ID } from "./core/db/client";
export { addUser, findUser, linkLogin, userForLogin, type Account, type User } from "./core/users";

/** Brings the schema up to date, for an app that opens a store per person and does this once at the start. */
export const updateSchema = (db: Db): Promise<string[]> => applyMigrations(db, MIGRATIONS);

/**
 * A store on this database, for one user (row-level security scopes every read and write to them). Leave the user out
 * only while there is one: with more people in the database it throws, so a forgotten id never opens someone else's data. Brings the schema up to date first, so it is safe to call on every start.
 * For a database another app looks after, pass `{ migrate: false }`: the schema is only checked, and a version
 * that doesn't fit throws.
 */
export async function openPostgres(db: Db, userId?: string, o: { migrate?: boolean } = {}): Promise<Store> {
  await (o.migrate === false ? checkMigrations : applyMigrations)(db, MIGRATIONS);
  if (!userId) {
    const [others] = await db.query("select 1 from users where id not in ($1, $2) limit 1", [OWNER_ID, DEMO_ID]);
    if (others) throw new Error("Whose tally? This database has more than one person, so openPostgres needs a user id.");
  }
  return postgresStore(asUser(db, userId || OWNER_ID));
}
