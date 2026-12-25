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
});
