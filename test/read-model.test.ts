import { beforeEach, describe, expect, it, vi } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { findRows, readLedger, readMonth, readView, type RowFilter } from "../src/core/db/read-model";
import { view, warm } from "../src/worker/views";
import { buildReport } from "../src/core/report";
import { version } from "../package.json";
import { testDb } from "./helpers/pglite";
import { line as row } from "./helpers/rows";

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
    const truth = await next().rows.list();
    expect(rows).toEqual(truth);
    expect(summary.report).toEqual(buildReport(truth, await next().know()));
    expect(summary.categories).toEqual(expect.arrayContaining(["Groceries", "Salary"]));
    // Another Worker holds nothing in memory: it reads the saved rows.
    const built = await builtAt();
    vi.resetModules();
    const other = await import("../src/core/db/read-model");
    const t = next();
    expect((await other.readLedger(t.db, t, ALL)).rows).toEqual(truth);
    expect((await other.readMonth(t.db, t, "2026-12")).rows.map((r) => r.name)).toEqual(["Shop c"]);
    expect(await builtAt()).toBe(built);
  });

  it("filters by dates and by month", async () => {
    const s = next();
    expect((await readLedger(s.db, s, { from: "2026-11-01", to: "2026-11-30" })).rows.map((r) => r.name)).toEqual(["Shop b", "Shop a"]);
    expect((await readMonth(s.db, s, "2026-12")).rows.map((r) => r.name)).toEqual(["Shop c"]);
    expect((await readMonth(s.db, s, "2025-01")).rows).toEqual([]);
  });

  it("finds the same payments in the database as in the rows it still holds", async () => {
    const s = next();
    await s.import([row("e", "2026-11-21", 20.5, { kind: "Spend", category: "Groceries" }), row("f", "2026-11-22", -7, { kind: undefined, category: null, needsReview: true })]);
    await s.rows.update((await s.rows.list()).find((r) => r.name === "Shop c")!.id, { notes: "50% off_now" });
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
    await readLedger(s.db, s, ALL);
    vi.resetModules(); // holds nothing in memory
    const other = await import("../src/core/db/read-model");
    for (const [f, names] of asks) {
      expect((await other.findRows(s.db, s, f)).rows.map((r) => r.name), `database ${JSON.stringify(f)}`).toEqual(names);
      expect((await findRows(s.db, s, f)).rows.map((r) => r.name), `held ${JSON.stringify(f)}`).toEqual(names);
    }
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
    await next().rows.update(b!.id, { name: "Lunch", category: "Restaurants", share: 0.5 });
    s = next();
    let after = await readMonth(s.db, s, "2026-11");
    expect(after.rows[0]).toMatchObject({ name: "Lunch", category: "Restaurants", share: 0.5 });
    expect(after.summary.report.months.find((m) => m.month === "2026-11")!.spending).toBeCloseTo(10 + 20.5 / 2);

    const [batch] = (await db.query("select batch::text from judgments where by = 'you' and field = 'category' order by created_at desc limit 1")).map((r) => r.batch);
    await next().undo(batch);
    s = next();
    after = await readMonth(s.db, s, "2026-11");
    expect(after.rows[0]).toMatchObject({ category: "Groceries" });

    await next().import([row("e", "2026-11-25", -7)]);
    s = next();
    expect((await readMonth(s.db, s, "2026-11")).rows.map((r) => r.name)).toContain("Shop e");
  });

  it("a write that skips tally's own operations (raw SQL) is still caught by the stamp", async () => {
    let s = next();
    await readMonth(s.db, s, "2026-12");
    await db.query("update facts set amount = -6 where date = '2026-12-01'");
    s = next();
    expect((await readMonth(s.db, s, "2026-12")).rows[0]!.amountHome).toBe(-6);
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

describe("saved list reads (read_views)", () => {
  const savedAt = async (name: string) => (await db.query("select built_at::text from read_views where name = $1", [name]))[0]?.built_at;

  it("builds an answer again that another release saved", async () => {
    const read = (answer: string) => { const s = next(); return readView(s.db, "words", "2026-12-18", async () => answer); };
    await read("old words");
    expect(await read("new words")).toBe("old words");
    const changed = await db.query("update read_views set source = replace(source, $1, '0.0.1') where source like $1 || '|%' returning name", [version]);
    expect(changed).toHaveLength(1);
    expect(await read("new words")).toBe("new words");
  });

  it("answers like the live list, builds once per core and day, and again when either moves", async () => {
    let builds = 0;
    const build = (s: ReturnType<typeof next>) => async () => (builds++, (await s.rows.list()).map((r) => r.name));
    let s = next();
    expect(await readView(s.db, "names", "2026-12-18", build(s))).toEqual((await next().rows.list()).map((r) => r.name));
    const first = await savedAt("names");
    s = next();
    expect(await readView(s.db, "names", "2026-12-18", build(s))).toHaveLength(4);
    expect(builds).toBe(1);
    expect(await savedAt("names")).toBe(first);

    // The day moved: built again.
    s = next();
    await readView(s.db, "names", "2026-12-19", build(s));
    expect(builds).toBe(2);

    // The core moved: built again, with the new row.
    await next().import([row("e", "2026-12-05", -7)]);
    s = next();
    expect(await readView(s.db, "names", "2026-12-19", build(s))).toContain("Shop e");
    expect(builds).toBe(3);
  });

  it("doesn't save an answer when the core moved while it was being built", async () => {
    const s = next();
    const out = await readView(s.db, "late", "2026-12-18", async () => {
      await next().import([row("f", "2026-12-06", -1)]);
      return "old";
    });
    expect(out).toBe("old");
    expect(await savedAt("late")).toBeUndefined();
  });

  it("the Inbox, accounts and people lists come from the saved reads and follow writes", async () => {
    const s = next();
    const first = await view(s, "inbox");
    expect(await savedAt("inbox")).toBeDefined();
    expect(await view(next(), "inbox")).toEqual(first);
    await warm(next());
    // No exchange rates here (fetch fails): balances are answered but not kept, so the next read tries again.
    expect(await savedAt("balances")).toBeUndefined();
    for (const name of ["subscriptions", "accounts", "people", "rules", "rule-items", "groups", "trips"]) expect(await savedAt(name)).toBeDefined();
    await next().accounts.save({ name: "Cash", currency: "EUR" } as never);
    expect((await view(next(), "accounts")).accounts.map((a) => a.name)).toContain("Cash");
  });

  it("a store that loaded before someone else's write never saves its old core under the new stamp", async () => {
    const s = next();
    await warm(s); // s now holds the core as it was
    await next().import([row("g", "2026-12-09", -7)]); // another request writes
    await warm(s); // e.g. warmSoon's second pass, on the same store
    const t = next();
    expect((await readMonth(t.db, t, "2026-12")).rows.map((r) => r.name)).toContain("Shop g");
  });
});
