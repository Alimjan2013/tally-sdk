import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { pgliteDb } from "../src/core/db/client";
import { applyMigrations } from "../src/core/db/migrate";

import { MIGRATIONS as files } from "../src/core/db/migrations";

describe("applyMigrations", () => {
  it("builds the schema from nothing, then does nothing the second time", async () => {
    const pg = new PGlite();
    const db = pgliteDb(pg);
    const first = await applyMigrations(db, files);
    expect(first).toEqual(Object.keys(files).sort());
    // A new database knows nothing about anyone: no accounts, no rules.
    expect((await db.query("select count(*)::int n from things"))[0].n).toBe(0);
    expect(await applyMigrations(db, files)).toEqual([]);
  });

  it("a database that ran the old migrations skips the squashed schema; one that stopped halfway is refused", async () => {
    const pg = new PGlite();
    const db = pgliteDb(pg);
    await pg.exec("create table schema_migrations (version text primary key, applied_at timestamptz not null default now()); insert into schema_migrations values ('0017_about_is_a_judgment')");
    // Only the squashed baseline: this fake database has no tables for the later migrations to change.
    const baseline = { "0000_schema": files["0000_schema"]! };
    await expect(applyMigrations(db, baseline)).rejects.toThrow(/0018_category_answers/);
    await pg.exec("insert into schema_migrations values ('0018_category_answers')");
    expect(await applyMigrations(db, baseline)).toEqual([]);
    expect((await db.query("select version from schema_migrations order by 1")).map((r) => r.version)).toContain("0000_schema");
  });
});
