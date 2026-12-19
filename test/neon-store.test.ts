import { beforeEach, describe, expect, it } from "vitest";
import { dbStore } from "../src/core/db/core";
import { runStep } from "../src/core/pipeline";
import { neonStore } from "../src/core/db/neon-store";
import type { LedgerRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";
import { FI_ANSWERS } from "./helpers/fi-pack";

const row = (importId: string, date: string, amount: number, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId,
  account: "Revolut",
  date,
  name: `Shop ${importId}`,
  amount,
  currency: "EUR",
  amountHome: amount,
  fee: 0,
  bankType: "Card Payment",
  kind: "Spend",
  category: "Groceries & Food",
  share: 1,
  needsReview: false,
  ...extra,
});

/** No network: exchange rates are never needed in these tests (all EUR). */
const noFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;

let store: ReturnType<typeof neonStore>;
beforeEach(async () => {
  store = neonStore(await testDb(), { fetch: noFetch });
});

describe("neon store: ledger", () => {
  it("imports new rows once and lists them newest first", async () => {
    const rows = [row("a", "2026-11-02", -10), row("b", "2026-11-03", -20.5)];
    expect(await store.import(rows)).toEqual({ created: 2, skipped: 0, errors: [] });
    expect(await store.import([...rows, row("c", "2026-11-04", -1)])).toEqual({ created: 1, skipped: 2, errors: [] });
    const list = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(list.map((t) => t.amountHome)).toEqual([-1, -20.5, -10]);
    expect(list[0]).toMatchObject({ account: "Revolut", kind: "Spend", share: 1, receiptItems: 0, matched: false });
    // The test household's own categories (FI_ANSWERS) plus the one the import added.
    expect((await store.categories.list()).filter((c) => !(Object.values(FI_ANSWERS) as string[]).includes(c))).toEqual(["Groceries & Food"]);
  });

  it("renames a row and keeps the bank's text, and logs the edit", async () => {
    await store.import([row("a", "2026-11-02", -10)]);
    const [t] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const edited = await store.rows.update(t.id, { name: "Lunch with Sam", category: "Dining & Cafes", share: 0.5 });
    expect(edited).toMatchObject({ name: "Lunch with Sam", bankName: "Shop a", category: "Dining & Cafes", share: 0.5 });
    // A second rename keeps the first bank text.
    expect((await store.rows.update(t.id, { name: "Lunch" })).bankName).toBe("Shop a");
    const names = await store.db.query("select value from judgments where field = 'name' and by = 'you' order by created_at");
    expect(names.map((r) => r.value)).toEqual(["Lunch with Sam", "Lunch"]);
    expect(await store.categories.list()).toContain("Dining & Cafes");
  });
});

describe("neon store: transfers", () => {
  it("links the two sides of an own-account transfer", async () => {
    await store.import([
      row("out", "2026-11-02", -800, { account: "S-Pankki", kind: "Move", category: "Internal Transfer", name: "To joint" }),
      row("in", "2026-11-03", 800, { account: "Revolut Joint", kind: "Move", category: "Internal Transfer", name: "From S-Pankki", share: 0.5 }),
    ]);
    const res = await runStep(dbStore(store.db), "transfers", { from: "2026-11-01" });
    expect(res.linkedPairs).toBe(1);
    const list = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(list.every((t) => t.matched)).toBe(true);
    // Already linked rows are left alone the next time.
    expect((await runStep(dbStore(store.db), "transfers", { from: "2026-11-01" })).alreadyLinked).toBe(2);
  });
});

describe("neon store: groups and rules", () => {
  it("sums a group's rows", async () => {
    await store.import([row("hotel", "2026-11-20", -400), row("back", "2026-11-25", 100, { kind: "Spend", category: "Trip" })]);
    const g = await store.groups.create({ name: "Lisbon", date: "2026-12-15" });
    for (const t of await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })) await store.rows.update(t.id, { group: g.id });
    const [s] = await store.groups.list();
    expect(s).toMatchObject({ name: "Lisbon", paid: 400, paidBack: 100, netCost: 300 });
    expect((await store.groups.update(g.id, { notes: "x" })).notes).toBe("x");
  });

  it("keeps one rule per merchant", async () => {
    const a = await store.rules.save({ merchant: "prisma", kind: "Spend", category: "Groceries & Food", share: null });
    await store.rules.save({ merchant: "prisma", kind: "Spend", category: "Household", share: 0.5 });
    const rules = await store.rules.list();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ id: a.id, category: "Household", share: 0.5 });
    await store.rules.delete(a.id);
    expect(await store.rules.list()).toEqual([]);
  });
});

describe("neon store: balances", () => {
  it("adds rows after the last snapshot and archives a check", async () => {
    await store.import([row("x", "2026-11-10", -50, { account: "S-Pankki" })]);
    const snap = await store.balances.addSnapshot({ account: "S-Pankki", date: "2026-11-01", balance: 1000, currency: "EUR", source: "Manual", expected: null, gap: null, note: "" });
    const { summary } = await store.balances.summary("2026-11-30", noFetch);
    expect(summary.accounts.find((a) => a.account === "S-Pankki")!.balance).toBe(950);
    await store.balances.archiveSnapshot(snap.id, true);
    expect((await store.balances.summary("2026-11-30", noFetch)).snaps).toHaveLength(0);
    await store.balances.archiveSnapshot(snap.id, false);
    expect((await store.balances.summary("2026-11-30", noFetch)).snaps).toHaveLength(1);
  });

  it("saves a statement's closing balance once", async () => {
    const found = [{ account: "Wise" as const, date: "2026-11-29", balance: 12.5, currency: "EUR" }];
    await store.balances.fromStatement(found as any);
    await store.balances.fromStatement(found as any);
    expect((await store.balances.summary("2026-11-30", noFetch)).snaps).toHaveLength(1);
    // The same day with a new number (the bank's end of day): updated, not added.
    await store.balances.fromStatement([{ ...found[0], balance: 10 }] as any);
    const { snaps } = await store.balances.summary("2026-11-30", noFetch);
    expect(snaps.map((s) => s.balance)).toEqual([10]);
  });
});

describe("neon store: receipts", () => {
  const items = [
    { item: "Milk", price: 1.5, discount: false, subCategory: "Dairy" },
    { item: "Bread", price: 2.5, discount: false, subCategory: "Bakery" },
  ];

  it("saves items on a payment, refuses a second save, replaces and undoes", async () => {
    await store.import([row("p", "2026-11-10", -4)]);
    const [t] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const fileKey = "documents/2026-11-10/0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10";
    const saved = await store.receipts.save({ date: "2026-11-10", ledgerRow: t.id, items, replace: false, store: "Lidl", sharedBy: 2, fileKey });
    expect(saved).toMatchObject({ created: 2, share: 0.5 });
    const linked = await store.receipts.ofRow(t.id);
    expect(linked.items.map((i) => i.item)).toEqual(["Milk", "Bread"]);
    expect(linked.fileKeys).toEqual([fileKey]);
    expect(await store.receipts.save({ date: "2026-11-10", ledgerRow: t.id, items, replace: false })).toEqual({ conflict: 2 });

    const removed = await store.receipts.remove({ ledgerRow: t.id });
    expect(removed).toMatchObject({ removed: 2, share: 1 });
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0]).toMatchObject({ share: 1, receiptItems: 0 });

    const back = await store.receipts.restore(removed.pageIds);
    expect(back).toMatchObject({ restored: 2, ledgerRow: t.id, share: 0.5 });
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0].receiptItems).toBe(2);
  });

  it("names the row from its document once, but never over a name you set unless sent from the page", async () => {
    await store.import([row("p", "2026-11-10", -4, { name: "Norwegian" })]);
    const [t] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const save = (force: boolean) => store.receipts.save({ date: "2026-11-10", ledgerRow: t.id, items, replace: true, rowName: "Norwegian – Flights", renameForce: force });
    expect(await save(false)).toMatchObject({ renamed: "Norwegian – Flights" });
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0]).toMatchObject({ name: "Norwegian – Flights", bankName: "Norwegian" });
    await store.rows.update(t.id, { name: "Lisbon flights" });
    expect((await save(false)).renamed).toBeUndefined();
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0].name).toBe("Lisbon flights");
    expect(await save(true)).toMatchObject({ renamed: "Norwegian – Flights" });
  });

  it("keeps a receipt waiting and links it after the bank import", async () => {
    const saved = await store.receipts.save({ date: "2026-11-10", ledgerRow: null, items, replace: false, store: "Lidl", total: 4, note: "Groceries" });
    expect((await runStep(dbStore(store.db), "receipts", { fetch: store.fetch })).waitingIds).toEqual([saved.receiptId]);
    await store.import([row("p", "2026-11-11", -4), row("other", "2026-11-11", -9)]);
    const res = await runStep(dbStore(store.db), "receipts", { fetch: store.fetch });
    expect(res.linked).toHaveLength(1);
    const t = (await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).find((x) => x.amountHome === -4)!;
    expect(t.receiptItems).toBe(2);
    expect(t.notes).toBe("Groceries");
  });

  it("auto: links a read receipt to the one payment with the same amount, and spots a resend", async () => {
    await store.import([row("p", "2026-11-10", -4)]);
    const read = { kind: "receipt" as const, summary: "", incoming: false, store: "Lidl", date: "2026-11-10", currency: "EUR", total: 4, items: items.map((i) => ({ ...i, original: i.item })) };
    const first = await store.autoReceipt({ apiKey: "x" }, { read } as any, { source: "email" });
    expect(first.status).toBe("linked");
    const src = await store.db.query("select distinct source from facts where type = 'document'");
    expect(src).toEqual([{ source: "email" }]);
    expect((await store.autoReceipt({ apiKey: "x" }, { read } as any)).status).toBe("duplicate");
  });
});
