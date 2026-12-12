import { describe, expect, it } from "vitest";
import { testDb } from "./helpers/pglite";
import { splitSql } from "../src/core/db/client";
import { loadCore } from "../src/core/db/core-store";
import { neonStore } from "../src/core/db/neon-store";
import { addManual, listDebts, splitRow } from "../src/core/db/store-debts";
import { createPerson, listPeople } from "../src/core/people";
import { createTrip, tagRows } from "../src/core/trips";
import { decide, project, type Judgment } from "../src/core/project";

const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));

describe("project(facts, judgments, things)", () => {
  it("rows, renames, trips, splits, debts, receipts and balances", async () => {
    const db = await testDb();
    const store = neonStore(db);
    await store.importRows([
      { importId: "r1", account: "Revolut", date: "2026-11-01", name: "K-Market", amount: -10, currency: "EUR", amountEur: -10, fee: 0, bankType: "Card", kind: "Spend", category: "Groceries & Food", share: 1, needsReview: false },
      { importId: "r2", account: "Revolut", date: "2026-11-02", name: "Car rental", amount: -320, currency: "EUR", amountEur: -320, fee: 0, bankType: "Card", kind: "Spend", category: "Transport & Travel", share: 1, needsReview: true },
      { importId: "r3", account: "S-Pankki", date: "2026-11-03", name: "To joint", amount: -800, currency: "EUR", amountEur: -800, fee: 0, bankType: "Transfer", kind: "Move", category: null, share: 1, needsReview: false },
    ] as any);
    const [kmarket, car] = (await db.query("select id::text from facts where type = 'bank' order by external_id")).map((r) => r.id as string);
    await store.updateTxn(kmarket, { name: "Groceries for the party", notes: "party" });
    const trip = await createTrip(db, { name: "Lisbon", start: "2026-12-15", end: "2026-12-24" });
    await tagRows(db, trip.id, [car]);
    const a = await createPerson(db, { name: "Friend A" });
    await splitRow(db, car, { people: [{ personId: a.id, weight: 3 }], myWeight: 1 });
    await addManual(db, a.id, 25, "Concert tickets");
    await store.createSnapshot({ account: "Danske", date: "2026-11-30", balance: 1200, currency: "EUR", source: "Manual", expected: null, gap: null, note: "" } as any);
    await store.saveReceipt({ date: "2026-11-01", ledgerRow: kmarket, store: "K-Market", replace: false, items: [{ item: "Milk", price: 1.2 }, { item: "Bread", price: 8.8 }] } as any);

    const state = project(await loadCore(db));

    expect(byId(state.rows)).toEqual(byId(await store.listTxns("0001-01-01", "9999-12-31")));
    const party = state.rows.find((r) => r.id === kmarket)!;
    expect(party).toMatchObject({ name: "Groceries for the party", bankName: "K-Market", receiptItems: 2, notes: "party" });
    expect(state.rows.find((r) => r.id === car)).toMatchObject({ trip: trip.id, share: 0.25, needsReview: true });
    expect(byId(state.debts)).toEqual(byId(await listDebts(db)));
    expect(byId(state.people)).toEqual(byId(await listPeople(db)));
    expect(state.snapshots.map((s) => [s.account, s.balance])).toEqual([["Danske", 1200]]);
    expect(state.documents).toMatchObject([{ store: "K-Market", txnId: kmarket, removed: false, items: [{ item: "Milk" }, { item: "Bread" }] }]);
  });

  it("the newest judgment decides; proposals and undone ones don't", () => {
    const j = (value: string, created: string, extra: Partial<Judgment> = {}): Judgment => ({
      id: value, subjectType: "fact", subjectId: "f1", field: "category", value, by: "you", confidence: null, reason: "", proposed: false, created, undone: null, ...extra,
    });
    const pick = (js: Judgment[]) => [...decide(js).values()].map((x) => x.value);
    expect(pick([j("Old", "2026-01-01"), j("New", "2026-02-01")])).toEqual(["New"]);
    expect(pick([j("Old", "2026-01-01"), j("Undone", "2026-02-01", { undone: "2026-02-02" })])).toEqual(["Old"]);
    expect(pick([j("Old", "2026-01-01"), j("Suggested", "2026-02-01", { proposed: true, by: "model" })])).toEqual(["Old"]);
  });
});

describe("splitSql", () => {
  it("keeps function and do-block bodies whole", () => {
    const sql = "create table a (x int);\ncreate function f() returns void language plpgsql as $fn$\nbegin\n  delete from a;\nend\n$fn$;\ndo $$ begin perform 1;\nend $$;\nselect 1;";
    expect(splitSql(sql)).toHaveLength(4);
  });
});
