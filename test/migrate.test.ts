import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/core/db/client";
import { applyMigrations } from "../src/core/db/migrate";

const dir = join(__dirname, "../migrations");
const files = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".sql")).map((f) => [f.replace(/\.sql$/, ""), readFileSync(join(dir, f), "utf8")]));

describe("applyMigrations", () => {
  it("builds the schema from nothing, then does nothing the second time", async () => {
    const pg = new PGlite();
    const db: Db = {
      query: async (t, p = []) => (await pg.query(t, p as any[])).rows as any[],
      batch: async (st) => { const out: any[][] = []; await pg.transaction(async (tx) => { for (const s of st) out.push((await tx.query(s.text, (s.params ?? []) as any[])).rows as any[]); }); return out; },
      transaction: async (st) => { await pg.transaction(async (tx) => { for (const s of st) await tx.query(s.text, (s.params ?? []) as any[]); }); },
    };
    const first = await applyMigrations(db, files);
    expect(first).toEqual(Object.keys(files).sort());
    // A new database knows nothing about anyone: no accounts, no rules.
    expect((await db.query("select count(*)::int n from things"))[0].n).toBe(0);
    expect(await applyMigrations(db, files)).toEqual([]);
  });

  it("a database that ran the old migrations skips the squashed schema; one that stopped halfway is refused", async () => {
    const pg = new PGlite();
    const db: Db = {
      query: async (t, p = []) => (await pg.query(t, p as any[])).rows as any[],
      batch: async () => [],
      transaction: async (st) => { await pg.transaction(async (tx) => { for (const s of st) await tx.query(s.text, (s.params ?? []) as any[]); }); },
    };
    await pg.exec("create table schema_migrations (version text primary key, applied_at timestamptz not null default now()); insert into schema_migrations values ('0017_about_is_a_judgment')");
    await expect(applyMigrations(db, files)).rejects.toThrow(/0018_category_answers/);
    await pg.exec("insert into schema_migrations values ('0018_category_answers')");
    expect(await applyMigrations(db, files)).toEqual([]);
    expect((await db.query("select version from schema_migrations order by 1")).map((r) => r.version)).toContain("0000_schema");
  });
});
