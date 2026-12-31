import { beforeEach, describe, expect, it } from "vitest";
import { findRows, readLedger, readMonth, view, type RowFilter } from "../src/server/reads";
import { buildReport } from "../src/core/report";
import type { Db } from "../src/sqlite/db";
import type { LedgerStore } from "../src/sqlite/ledger";
import { storeOf, testDb } from "./helpers/db";
import { line as row } from "./helpers/rows";

const noFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
const ALL = { from: "2000-01-01", to: "2100-12-31" };

let db: Db;
/** The store a running ledger has: it keeps what it worked out. */
let store: LedgerStore;
/** One that has read nothing yet: the truth. */
const fresh = () => storeOf(db, { fetch: noFetch });

beforeEach(async () => {
  db = await testDb();
  store = fresh();
  await store.import([row("a", "2026-11-02", -10), row("b", "2026-11-20", -20.5), row("c", "2026-12-01", -5), row("d", "2026-10-15", 3000, { kind: "Earn", category: "Salary" })]);
});

describe("the rows and the report", () => {
  it("are what the books say: rows in order, report and categories", async () => {
    const { rows, summary } = await readLedger(store, ALL);
    const truth = await fresh().rows.list();
    expect(rows).toEqual(truth);
    expect(summary.report).toEqual(buildReport(truth, await fresh().know()));
    expect(summary.categories).toEqual(expect.arrayContaining(["Groceries", "Salary"]));
  });

  it("filters by dates and by month", async () => {
    expect((await readLedger(store, { from: "2026-11-01", to: "2026-11-30" })).rows.map((r) => r.name)).toEqual(["Shop b", "Shop a"]);
    expect((await readMonth(store, "2026-12")).rows.map((r) => r.name)).toEqual(["Shop c"]);
    expect((await readMonth(store, "2025-01")).rows).toEqual([]);
  });

  it("finds payments by amount, words, category and what waits for you", async () => {
    await store.import([row("e", "2026-11-21", 20.5, { kind: "Spend", category: "Groceries" }), row("f", "2026-11-22", -7, { kind: undefined, category: null, needsReview: true })]);
    await store.rows.update((await store.rows.list()).find((r) => r.name === "Shop c")!.id, { notes: "50% off_now" });
    const span = { from: "2026-10-01", to: "2026-12-31" };
    const asks: [RowFilter, string[]][] = [
      [{ ...span, amount: 20.5 }, ["Shop e", "Shop b"]],
      [{ ...span, amount: 20, within: 0.5 }, ["Shop e", "Shop b"]],
      [{ ...span, text: "SHOP A" }, ["Shop a"]],
      [{ ...span, text: "% off_" }, ["Shop c"]],
      [{ ...span, category: "Salary" }, ["Shop d"]],
      [{ ...span, category: "" }, ["Shop f"]],
      [{ ...span, needsReview: true }, ["Shop f"]],
      [{ ...span, event: "none" }, []],
      [{ ...span, account: "none" }, []],
    ];
    for (const [f, names] of asks) expect((await findRows(store, f)).rows.map((r) => r.name), JSON.stringify(f)).toEqual(names);
  });

  it("are worked out once while nothing changed, and again after an edit, an undo or an import, whoever wrote it", async () => {
    let lists = 0;
    const list = store.rows.list;
    store.rows.list = ((...a: Parameters<typeof list>) => (lists++, list(...a))) as typeof list;
    const [b] = (await readMonth(store, "2026-11")).rows;
    await readLedger(store, ALL);
    expect(lists).toBe(1);

    await fresh().rows.update(b!.id, { name: "Lunch", category: "Restaurants", share: 0.5 });
    let after = await readMonth(store, "2026-11");
    expect(lists).toBe(2);
    expect(after.rows[0]).toMatchObject({ name: "Lunch", category: "Restaurants", share: 0.5 });
    expect(after.summary.report.months.find((m) => m.month === "2026-11")!.spending).toBeCloseTo(10 + 20.5 / 2);

    await fresh().undo((await store.store.load()).judgments.at(-1)!.batch!);
    after = await readMonth(store, "2026-11");
    expect(after.rows[0]).toMatchObject({ category: "Groceries" });

    await fresh().import([row("e", "2026-11-25", -7)]);
    expect((await readMonth(store, "2026-11")).rows.map((r) => r.name)).toContain("Shop e");
  });
});

describe("the lists", () => {
  it("are kept for the day and the books they were made from", async () => {
    let made = 0;
    const list = store.trips.list;
    store.trips.list = ((...a: Parameters<typeof list>) => (made++, list(...a))) as typeof list;
    await view(store, "trips", "2026-12-18");
    await view(store, "trips", "2026-12-18");
    expect(made).toBe(1);
    await view(store, "trips", "2026-12-19");
    expect(made).toBe(2);
    await store.trips.create({ name: "Rome" });
    expect((await view(store, "trips", "2026-12-19")).trips.map((t) => t.name)).toEqual(["Rome"]);
  });

  it("balances without exchange rates are answered but not kept", async () => {
    let asked = 0;
    const summary = store.balances.summary;
    store.balances.summary = ((...a: Parameters<typeof summary>) => (asked++, summary(...a))) as typeof summary;
    await view(store, "balances", "2026-12-18");
    await view(store, "balances", "2026-12-18");
    expect(asked).toBe(2);
  });

  it("an answer worked out while the books changed is not kept as the new one", async () => {
    const list = store.trips.list;
    let once = true;
    store.trips.list = (async (...a: Parameters<typeof list>) => {
      const was = await list(...a);
      if (once) (once = false), await fresh().trips.create({ name: "Rome" });
      return was;
    }) as typeof list;
    expect((await view(store, "trips", "2026-12-18")).trips).toEqual([]);
    expect((await view(store, "trips", "2026-12-18")).trips.map((t) => t.name)).toEqual(["Rome"]);
  });
});
