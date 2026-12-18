import { beforeEach, describe, expect, it } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { readLedger, readMonth } from "../src/core/db/read-model";
import { buildReport } from "../src/core/report";
import type { LedgerRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";

const row = (importId: string, date: string, amount: number, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, account: "Revolut", date, name: `Shop ${importId}`, amount, currency: "EUR", amountEur: amount, fee: 0,
  bankType: "Card Payment", kind: "Spend", category: "Groceries & Food", share: 1, needsReview: false, ...extra,
});
const noFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
const ALL = { from: "2000-01-01", to: "2100-12-31" };

let db: Awaited<ReturnType<typeof testDb>>;
let store: ReturnType<typeof neonStore>;
/** A fresh store on the same database, like the next request. */
const next = () => neonStore({ ...db }, { fetch: noFetch }); // a new Db object, like each Worker request (load is cached per Db)
const builtAt = async () => (await db.query("select built_at::text from read_state"))[0]?.built_at;

beforeEach(async () => {
  db = await testDb();
  store = next();
  await store.import([row("a", "2026-11-02", -10), row("b", "2026-11-20", -20.5), row("c", "2026-12-01", -5), row("d", "2026-10-15", 3000, { kind: "Earn", category: "Salary" })]);
});

describe("read side (read_rows / read_state)", () => {
  it("serves exactly what projecting the core gives: rows in order, report and categories", async () => {
    const s = next();
    const { rows, summary } = await readLedger(s.db, s, ALL);
    const truth = await next().rows();
    expect(rows).toEqual(truth);
    expect(summary.report).toEqual(buildReport(truth, await next().know()));
    expect(summary.categories).toEqual(expect.arrayContaining(["Groceries & Food", "Salary"]));
  });

  it("filters by dates and by month", async () => {
    const s = next();
    expect((await readLedger(s.db, s, { from: "2026-11-01", to: "2026-11-30" })).rows.map((r) => r.name)).toEqual(["Shop b", "Shop a"]);
    expect((await readMonth(s.db, s, "2026-12")).rows.map((r) => r.name)).toEqual(["Shop c"]);
    expect((await readMonth(s.db, s, "2025-01")).rows).toEqual([]);
  });

  it("builds once, then reads without rebuilding while nothing changed", async () => {
    let s = next();
    await readLedger(s.db, s, ALL);
    const first = await builtAt();
    s = next();
    await readMonth(s.db, s, "2026-11");
    expect(await builtAt()).toBe(first);
  });

  it("an edit, an undo and a new import all show on the next read", async () => {
    let s = next();
    const [b] = (await readMonth(s.db, s, "2026-11")).rows;
    await next().updateTxn(b!.id, { name: "Lunch", category: "Dining & Cafes", share: 0.5 });
    s = next();
    let after = await readMonth(s.db, s, "2026-11");
    expect(after.rows[0]).toMatchObject({ name: "Lunch", category: "Dining & Cafes", share: 0.5 });
    expect(after.summary.report.months.find((m) => m.month === "2026-11")!.spending).toBeCloseTo(10 + 20.5 / 2);

    const [batch] = (await db.query("select batch::text from judgments where by = 'you' and field = 'category' order by created_at desc limit 1")).map((r) => r.batch);
    await next().undo(batch);
    s = next();
    after = await readMonth(s.db, s, "2026-11");
    expect(after.rows[0]).toMatchObject({ category: "Groceries & Food" });

    await next().import([row("e", "2026-11-25", -7)]);
    s = next();
    expect((await readMonth(s.db, s, "2026-11")).rows.map((r) => r.name)).toContain("Shop e");
  });

  it("a write that skips tally's own operations (raw SQL) is still caught by the stamp", async () => {
    let s = next();
    await readMonth(s.db, s, "2026-12");
    await db.query("update facts set amount = -6 where date = '2026-12-01'");
    s = next();
    expect((await readMonth(s.db, s, "2026-12")).rows[0]!.amountEur).toBe(-6);
  });

  it("keeps users apart", async () => {
    const other = await db.root.query("insert into users (email, name, kind) values ('x@x.test', 'x', 'person') returning id::text");
    const odb = db.as(other[0].id);
    const o = neonStore(odb, { fetch: noFetch });
    expect((await readLedger(odb, o, ALL)).rows).toEqual([]);
    const s = next();
    expect((await readLedger(s.db, s, ALL)).rows).toHaveLength(4);
  });
});
