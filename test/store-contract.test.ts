import { DatabaseSync } from "node:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryStore } from "../src/core/store";
import { createTally } from "../src/index";
import { nodeDb } from "../src/node/db";
import { openSqlite } from "../src/sqlite";
import { dbContract, filesContract, storeContract, type Case } from "../src/testing";
import { memoryFiles } from "./helpers/app";

const check = (name: string, cases: Case[]) => describe(name, () => cases.forEach((c) => it(c.name, c.run)));

check("in memory", [...storeContract(() => memoryStore()), ...filesContract(memoryFiles)]);
check("SQLite on Node", [...dbContract(() => nodeDb(new DatabaseSync(":memory:"))), ...storeContract(() => openSqlite(nodeDb(new DatabaseSync(":memory:"))))]);

it("memoryStore: one write has one time, so lines saved together keep their order", async () => {
  let tick = 0;
  const store = memoryStore({}, { now: () => new Date(Date.UTC(2026, 0, 1) + tick++) });
  const tally = createTally({ store });
  await tally.tell({ accounts: [{ name: "Main" }] });
  await tally.import(["a", "b", "c"].map((id) => ({ importId: id, account: "Main", date: "2026-11-05", name: id, amount: -1, currency: "", fee: 0, bankType: "" })));
  expect((await tally.rows.list()).map((r) => r.name)).toEqual(["a", "b", "c"]);
});
