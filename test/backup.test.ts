import { expect, it } from "vitest";
import { listBackups, loadBackup, saveBackup } from "../src/sqlite/backup";
import { LEDGER } from "../src/sqlite/schema";
import { memoryFiles, OWNER } from "./helpers/app";
import { emptyDb, storeOf, testDb } from "./helpers/db";
import { line } from "./helpers/rows";

it("a backup brings the whole ledger back into an empty database, with the same numbers and undo", async () => {
  const db = await testDb();
  await storeOf(db).import([line("b1", "2026-11-02", -10, { name: 'Shop "Corner", Oy' }), line("b2", "2026-11-03", -5.55)]);
  const [row] = await storeOf(db).rows.list();
  await storeOf(db).rows.update(row!.id, { category: "Gifts" });
  const files = memoryFiles();
  const key = await saveBackup(files, OWNER, db, new Date("2026-12-01T00:00:00Z"));
  expect(await listBackups(files, OWNER)).toEqual([{ key, day: "2026-12-01", size: expect.any(Number) }]);
  // Nobody else's list has it.
  expect(await listBackups(files, crypto.randomUUID())).toEqual([]);

  const text = new TextDecoder().decode(files.all.get(key!)!.data);
  const back = emptyDb();
  expect(await loadBackup(back, LEDGER, text)).toMatchObject({ id: OWNER });
  expect(await storeOf(back).store.load()).toEqual(await storeOf(db).store.load());
  expect(await storeOf(back).report()).toEqual(await storeOf(db).report());
  const batch = (await storeOf(back).store.load()).judgments.at(-1)!.batch!;
  await storeOf(back).undo(batch);
  expect((await storeOf(back).rows.get(row!.id))!.category).not.toBe("Gifts");
  // Never over a ledger that has something in it, unless you say so.
  await expect(loadBackup(back, LEDGER, text)).rejects.toThrow();
});
