import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { pgliteDb } from "../src/core/db/client";
import { applyMigrations } from "../src/core/db/migrate";
import { neonStore } from "../src/core/db/neon-store";
import { OWNER_ID } from "../src/core/users";
import { line } from "./helpers/rows";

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

  it("makes a group an event without dates, with its payments and their amounts as they were", async () => {
    const db = pgliteDb(new PGlite());
    const before = Object.fromEntries(Object.entries(files).filter(([version]) => version < "0014"));
    await applyMigrations(db, before);
    await db.query(`select set_config('tally.user_id', '${OWNER_ID}', false)`);
    const store = neonStore(db);
    await store.import([line("buy", "2026-11-05", -1000, { category: "Gifts", share: 0.2 }), line("back", "2026-11-04", 800, { kind: "Move", to: "person", category: null } as never)]);
    const [{ id }] = await db.query(`insert into things (type, name, data) values ('event', 'Phone', '{"kind": "group", "date": "2026-11-04", "notes": "x"}') returning id::text`);
    await db.query(`insert into judgments (subject_type, subject_id, field, value, by) select 'fact', id::text, 'events', jsonb_build_array($1::text), 'you' from facts`, [id]);
    const was = (await store.report("2026-11"))!;
    expect(await applyMigrations(db, files)).toEqual(Object.keys(files).filter((version) => version >= "0014"));
    const fresh = neonStore(db);
    expect((await fresh.trips.list())[0]).toMatchObject({ id, name: "Phone", notes: "x", start: null, end: null, netCost: 200, suggested: [], rows: [{}, {}] });
    expect(await fresh.report("2026-11")).toEqual(was);
  });
});
