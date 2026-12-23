import { PGlite } from "@electric-sql/pglite";
import { asUser, OWNER_ID, pgliteDb, splitSql, type Db } from "../../src/core/db/client";
import { MIGRATIONS } from "../../src/core/db/migrations";
import { tellTally } from "./know";

/**
 * A fresh in-memory Postgres with tally's migrations applied, seen as the owner (row-level security
 * on, like every request in the Worker). `root` is the whole database; `as(id)` is another user.
 */
export async function testDb(o: { empty?: boolean } = {}): Promise<Db & { pg: PGlite; root: Db; as: (userId: string) => Db }> {
  const root = await rootTestDb();
  const db = { ...asUser(root, OWNER_ID), pg: root.pg, root, as: (id: string) => asUser(root, id) };
  // The owner is the test household (made-up): its rules, accounts and categories, told to tally as data.
  if (!o.empty) await tellTally(db, { employer: "example employer", kitty: { account: "Everyday", pocket: "Kitty" } });
  return db;
}

/** The whole test database, no user (migrations, users table). */
export async function rootTestDb(): Promise<Db & { pg: PGlite }> {
  const pg = new PGlite();
  for (const v of Object.keys(MIGRATIONS).sort()) await pg.exec(MIGRATIONS[v]!);
  const db: Db & { pg: PGlite } = { ...pgliteDb(pg), pg };
  return db;
}

export { splitSql };
