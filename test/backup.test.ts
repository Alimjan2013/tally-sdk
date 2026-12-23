import { describe, expect, it } from "vitest";
import { testDb } from "./helpers/pglite";
import { backupNeon, BACKUP_TABLES } from "../src/core/db/backup";

describe("monthly backup", () => {
  it("writes one CSV per table that exists today", async () => {
    const db = await testDb();
    const put: string[] = [];
    const out = await backupNeon(db.root, { put: async (k) => void put.push(k) }, new Date("2026-12-01T00:00:00Z"));
    expect(put).toHaveLength(BACKUP_TABLES.length);
    expect(out.files.find((f) => f.key.endsWith("/facts.csv"))!.rows).toBeGreaterThanOrEqual(0);
  });
});
