import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { asUser, OWNER_ID, splitSql, type Db } from "../../src/core/db/client";
import { tellTally } from "./know";

/**
 * A fresh in-memory Postgres with tally's migrations applied, seen as the owner (row-level security
 * on, like every request in the Worker). `root` is the whole database; `as(id)` is another user.
 */
export async function testDb(o: { empty?: boolean } = {}): Promise<Db & { pg: PGlite; root: Db; as: (userId: string) => Db }> {
  const root = await rootTestDb();
  const db = { ...asUser(root, OWNER_ID), pg: root.pg, root, as: (id: string) => asUser(root, id) };
  // The owner is the test household (made-up): its rules, accounts and categories, told to tally as data.
  if (!o.empty) await tellTally(db, { employer: "example employer", familyPocket: "Savings" });
  return db;
}

/** The whole test database, no user (migrations, users table). */
export async function rootTestDb(): Promise<Db & { pg: PGlite }> {
  const pg = new PGlite();
  const dir = join(__dirname, "../../migrations");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) await pg.exec(readFileSync(join(dir, f), "utf8"));
  const db: Db & { pg: PGlite } = {
    pg,
    batch: async (statements) => {
      const out: any[][] = [];
      await pg.transaction(async (tx) => {
        for (const s of statements) out.push((await tx.query(s.text, (s.params ?? []) as any[])).rows as any[]);
      });
      return out;
    },
    query: async (text, params = []) => (await pg.query(text, params as any[])).rows as any[],
    transaction: async (statements) => {
      await pg.transaction(async (tx) => {
        for (const s of statements) await tx.query(s.text, (s.params ?? []) as any[]);
      });
    },
  };
  return db;
}

export { splitSql };
