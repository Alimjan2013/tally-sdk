/** Nothing goes missing quietly: a failed import is fetched again, a failed step is an alert, a rule that can't work is refused. */
import { describe, expect, it } from "vitest";
import { listAlerts, recordSteps } from "../src/core/alerts";
import { listConnections, saveSession, setAccountTargets, syncBanks } from "../src/core/bank/sync";
import { dbStore } from "../src/core/db/core";
import { neonStore } from "../src/core/db/neon-store";
import { ingest } from "../src/core/ingest";
import { runPipeline } from "../src/core/pipeline";
import { buildReport, myAmount, type Txn } from "../src/core/report";
import { createTally, memoryStore } from "../src/index";
import { testDb } from "./helpers/pglite";

describe("bank sync", () => {
  it("asks for the same days again when the rows were not saved", async () => {
    const db = await testDb();
    await saveSession(db, { session_id: "s", aspsp: { name: "Business", country: "FI" }, accounts: [{ uid: "u1", currency: "EUR", name: "Main" }] } as any, null);
    await setAccountTargets(db, "u1", "Business", null);
    const line = (id: string, date: string) => ({ entry_reference: id, transaction_amount: { amount: "10", currency: "EUR" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: date, creditor: { name: `Shop ${id}` } });
    const all = [line("a", "2026-10-01"), line("b", "2026-12-01")];
    const asked: string[] = [];
    const eb: any = { balances: async () => [], transactions: async (_: string, from: string) => (asked.push(from), all.filter((x) => x.booking_date >= from)) };
    const base = { db, eb, saveBalances: async () => [], today: "2026-12-03" };
    await expect(syncBanks({ ...base, importRows: async () => Promise.reject(new Error("database unavailable")) })).rejects.toThrow("database unavailable");
    await expect(syncBanks({ ...base, importRows: async () => ({ created: 1, errors: ["2026-10-01…: too slow"] }) })).rejects.toThrow("too slow");
    expect((await listConnections(db))[0]!.accounts[0]!.syncedUntil).toBeNull();
    const got: string[] = [];
    await syncBanks({ ...base, importRows: async (rows) => (got.push(...rows.map((r) => r.date)), { created: rows.length, errors: [] }) });
    expect(got).toEqual(["2026-10-01", "2026-12-01"]);
    expect(new Set(asked).size).toBe(1);
    expect((await listConnections(db))[0]!.accounts[0]!.syncedUntil).toBe("2026-12-03");
  });

  it("a line that can't be read is an alert, and doesn't hold up the others", async () => {
    const db = await testDb();
    const store = neonStore(db);
    await store.tell({ accounts: [{ name: "Business" }] });
    await saveSession(db, { session_id: "s", aspsp: { name: "Business", country: "FI" }, accounts: [{ uid: "u1", currency: "EUR", name: "Main" }] } as any, null);
    await setAccountTargets(db, "u1", "Business", null);
    const line = (id: string, date: string) => ({ entry_reference: id, transaction_amount: { amount: "10", currency: "EUR" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: date, creditor: { name: `Shop ${id}` } });
    const eb: any = { balances: async () => [], transactions: async () => [line("a", "2026-12-01"), line("b", "2026-12-32")] };
    await syncBanks({ db, eb, saveBalances: async () => [], today: "2026-12-03", importRows: (rows) => ingest({ store }, rows) });
    expect((await store.rows.list()).map((r) => r.name)).toEqual(["Shop a"]);
    expect((await listConnections(db))[0]!.accounts[0]!.syncedUntil).toBe("2026-12-03");
    expect((await listAlerts(db)).map((a) => `${a.title}: ${a.text}`)).toEqual([expect.stringMatching(/^Reading a bank line failed: .*Shop b.*2026-12-32/)]);
  });
});

describe("a failed step", () => {
  it("opens an alert that names it, and the next good run closes it", async () => {
    const db = await testDb();
    const store = dbStore(db);
    let broken = true;
    const flaky = { ...store, load: async () => (broken ? Promise.reject(new Error("no connection")) : store.load()) };
    await recordSteps(db, await runPipeline(flaky, { steps: ["rules", "settle"] }));
    expect((await listAlerts(db)).map((a) => [a.title, a.text]).sort()).toEqual([
      ["Judgment engine · rules failed", "no connection"],
      ["Judgment engine · settle failed", "no connection"],
    ]);
    broken = false;
    await recordSteps(db, await runPipeline(flaky, { steps: ["rules"] }));
    expect((await listAlerts(db)).map((a) => a.subject)).toEqual(["Judgment engine · settle"]); // it didn't run, so it isn't fixed
  });
});

describe("rules that can't work", () => {
  const tally = () => createTally({ store: memoryStore() });
  it("are refused with a reason, and nothing is saved", async () => {
    const t = tally();
    const ok = { id: "ok", when: {}, then: { kind: "Spend" as const } };
    await expect(t.tell({ rules: [ok, { id: "typo", when: { nmae: "shop" } as any, then: { kind: "Earn" } }] })).rejects.toThrow('Rule "typo": unknown condition nmae');
    await expect(t.tell({ rules: [{ id: "bad", when: { name: "(oops" }, then: { kind: "Spend" } }] })).rejects.toThrow('Rule "bad": "(oops" is not a valid pattern');
    await expect(t.tell({ rules: [{ id: "kind", when: {}, then: { kind: "Expense" as any } }] })).rejects.toThrow("Spend, Earn or Move");
    await expect(t.tell({ categoryRules: [{ pattern: "*", category: "Food" }] })).rejects.toThrow("Category rule for Food");
    expect((await t.know()).rules).toEqual([]);
  });
});

describe("money in nobody has decided on", () => {
  const row = (p: Partial<Txn>): Txn => ({ id: Math.random().toString(36), date: "2026-10-05", name: "x", account: "A", amountHome: -10, kind: "Spend", category: null, share: 1, needsReview: false, notes: "", matched: false, ...p });
  it("is shown as waiting, not taken off spending", () => {
    const salary = row({ amountHome: 3000, needsReview: true });
    expect(myAmount(salary)).toBe(0);
    expect(buildReport([row({ amountHome: -100 }), salary]).months[0]).toMatchObject({ spending: 100, reimbursements: 0, income: 0, net: -100, waiting: 3000, needsReview: 1 });
    expect(buildReport([row({ amountHome: -100 }), { ...salary, kind: "Earn", needsReview: false }]).months[0]).toMatchObject({ spending: 100, income: 3000, waiting: 0 });
  });
  it("a payback in a kept-apart category comes off that category's total", () => {
    const rows = [row({ amountHome: -100, category: "Donations" }), row({ amountHome: 30, category: "Donations" })];
    expect(buildReport(rows, { tags: { apart: ["Donations"], everyday: [], answers: {} } as any }).months[0]).toMatchObject({ spending: 70, apart: 70 });
  });
});
