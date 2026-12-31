import { describe, expect, it, vi } from "vitest";
import { PIPELINE } from "../src/core/pipeline";
import { classifyRows } from "../src/core/importer";
import { ingest, ingestRows, linkImported } from "../src/server/bank-rows";
import { NOBODY, type Know } from "../src/core/rule-engine";
import type { MerchantRule } from "../src/core/merchant-rules";
import { tellTally } from "./helpers/know";
import type { RawRow } from "../src/core/types";
import { storeOf, testDb } from "./helpers/db";

const household = { me: ["Robin Example"], partner: ["Partner Example"] };
const newStore = async () => {
  const db = await testDb({ empty: true });
  await tellTally(storeOf(db), household);
  return storeOf(db, { fetch: noFetch });
};
const raw = (importId: string, date: string, name: string, amount: number, account = "Everyday", bankType = "Card Payment"): RawRow =>
  ({ importId, account, date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType }) as RawRow;
const noFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;

describe("one ingest path", () => {
  it("saves facts, the rules step decides them (your merchant rules too), saves once and links transfers", async () => {
    const store = await newStore();
    await store.rules.save({ merchant: "kiosk corner", kind: "Spend", category: "Restaurants", share: null });
    const deps = { store };
    const rows = [
      raw("a", "2026-11-02", "Greengrocer Central", -20),
      raw("b", "2026-11-03", "Kiosk Corner", -3),
      raw("out", "2026-11-04", "To joint Robin Example Partner Example", -800, "Business", "Transfer"),
    ];
    const res = await ingest(deps, rows);
    expect(res).toMatchObject({ created: 3, skipped: 0, errors: [], summary: { byRules: 1 } });
    const list = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(list.find((t) => t.name === "Kiosk Corner")).toMatchObject({ category: "Restaurants", kind: "Spend" });
    expect(list.find((t) => t.name === "Greengrocer Central")).toMatchObject({ category: "Groceries" });
    // The same file again adds nothing.
    expect(await ingest(deps, rows)).toMatchObject({ created: 0, skipped: 3 });
  });

  it("a dry run writes nothing", async () => {
    const store = await newStore();
    const res = await ingest({ store }, [raw("a", "2026-11-02", "Greengrocer", -5)], { dryRun: true });
    expect(res).toMatchObject({ summary: { rows: 1 } });
    expect(await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).toEqual([]);
  });

  it("the two halves do what ingest does, and the model steps only run when rows were added", async () => {
    const store = await newStore();
    const saved = await ingestRows({ store }, [raw("a", "2026-11-02", "Greengrocer", -5)]);
    expect(saved).toMatchObject({ created: 1, from: "2026-11-02", summary: { decided: 1 } });
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0]).toMatchObject({ category: "Groceries" });
    const linked = await linkImported({ store }, saved.from);
    expect(Object.keys(linked)).toEqual(["value", "rules", "transfers", "receipts", "groups", "settle", "model", "recurring"]);
    const again = await ingest({ store }, [raw("a", "2026-11-02", "Greengrocer", -5)]);
    expect(again).toMatchObject({ created: 0 });
    expect(again).not.toHaveProperty("model");
  });

  it("a failing step is reported, not thrown", async () => {
    const store = await newStore();
    const down = vi.spyOn(PIPELINE, "receipts").mockRejectedValue(new Error("receipts down"));
    const res = await ingest({ store }, [raw("a", "2026-11-02", "Greengrocer", -5)]);
    down.mockRestore();
    expect(res).toMatchObject({ created: 1, receipts: { error: "receipts down" } });
  });

  it("a line your rules say is not yours is kept as a fact but is no row, and is not decided again", async () => {
    const db = await testDb({ empty: true });
    await tellTally(storeOf(db), { ...household, kitty: { account: "Everyday", pocket: "Kitty" } });
    const store = storeOf(db, { fetch: noFetch });
    const pocket = { ...raw("p", "2026-11-05", "Lidl", -12), notes: "Everyday Kitty" } as RawRow;
    await ingest({ store }, [pocket, raw("q", "2026-11-05", "Greengrocer", -3)]);
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).map((t) => t.name)).toEqual(["Greengrocer"]);
    expect(await ingest({ store }, [pocket])).toMatchObject({ created: 0, skipped: 1 });
  });
});

describe("the rules step", () => {
  const know: Know = { me: NOBODY, partner: NOBODY, rules: [{ id: "fees", when: { name: "^kiosk$" }, then: { kind: "Spend", category: "Fees" } }], unpaired: [], categories: [], savings: [], accounts: [{ name: "Our Home", joint: true, share: 0.5 } as any], currency: "EUR" };
  const merchant: MerchantRule[] = [
    { id: "1", merchant: "kiosk", kind: "Spend", category: "Groceries", share: null },
    { id: "2", merchant: "kiosk corner", kind: "Spend", category: "Restaurants", share: 0.5 },
  ];
  it("your merchant rules settle the rows your row rules left open, and keep what a row rule decided", () => {
    const { rows, applied } = classifyRows([raw("1", "2026-11-02", "KIOSK 1234", -5), raw("2", "2026-11-02", "Kiosk Corner Oy", -5, "Our Home"), raw("3", "2026-11-02", "Kiosk", -5), raw("4", "2026-11-02", "Other", -5)], know, merchant);
    expect(applied).toBe(2);
    expect(rows[0]).toMatchObject({ category: "Groceries", needsReview: false, notes: "No rule matched this line · Your rule: kiosk" });
    expect(rows[1]).toMatchObject({ category: "Restaurants", share: 0.5 });
    expect(rows[2].category).toBe("Fees");
    expect(rows[3].needsReview).toBe(true);
  });
});
