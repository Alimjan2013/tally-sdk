import { expect, it } from "vitest";
import { backupNeon, BACKUP_TABLES } from "../src/core/db/backup";
import { neonStore } from "../src/core/db/neon-store";
import { testDb } from "./helpers/pglite";
import { line } from "./helpers/rows";

it("the monthly backup holds the rows themselves, one CSV per table", async () => {
  const db = await testDb();
  await neonStore(db).import([line("b1", "2026-11-02", -10, { name: 'Shop "Corner", Oy' })]);
  const put: Record<string, string> = {};
  const { files } = await backupNeon(db.root, { put: async (k, v) => void (put[k] = v) }, new Date("2026-12-01T00:00:00Z"));
  expect(Object.keys(put)).toEqual(BACKUP_TABLES.map((t) => `neon/2026-12-01/${t}.csv`));
  const [head, ...facts] = put["neon/2026-12-01/facts.csv"]!.trim().split("\n");
  expect(head).toContain("external_id");
  expect(facts).toHaveLength(1);
  expect(files.find((f) => f.key.endsWith("/facts.csv"))!.rows).toBe(1);
  expect(facts[0]).toContain("b1");
  expect(facts[0]).toContain('Shop \\""Corner\\"", Oy'); // JSON in a CSV cell: its quotes doubled
});
