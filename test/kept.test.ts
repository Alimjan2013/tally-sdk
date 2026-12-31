import { describe, expect, it } from "vitest";
import { dbStore } from "../src/core/db/core";
import { neonStore } from "../src/core/db/neon-store";
import { aiAsker } from "../src/core/engine/engine";
import { runStep } from "../src/core/pipeline";
import { buildReport, findRecurring, merchantKey, paidToPerson, type Txn } from "../src/core/report";
import { summarizeSubscriptions } from "../src/core/subscriptions";
import type { LedgerRow } from "../src/core/types";
import { DEMO_ACCOUNTS } from "../src/core/demo";
import { chatReply } from "./helpers/openai";
import { testDb } from "./helpers/pglite";

const txn = (id: string, date: string, amountHome: number, name: string, extra: Partial<Txn> = {}): Txn => ({
  id, date, name, account: "Main", amountHome, kind: "Spend", category: "Groceries", share: 1, needsReview: false, notes: "", matched: false, receiptItems: 0, ...extra,
});
const line = (importId: string, date: string, amount: number, name: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, account: "Everyday", date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "Card Payment", kind: "Spend", category: "Groceries", share: 1, needsReview: false, ...extra,
});

describe("what you kept", () => {
  const joint = "Our Home";
  const month = (rows: Txn[]) => buildReport(rows, { accounts: DEMO_ACCOUNTS, tags: { apart: [], everyday: [] } }).months[0]!;
  const pay = txn("pay", "2026-11-01", 2000, "Salary", { kind: "Earn", category: null });

  it("is not changed by the others' part of what you paid, before or after they pay it back", () => {
    const dinner = txn("d", "2026-11-05", -120, "Dinner for four", { share: 0.25 });
    expect(month([pay, dinner])).toMatchObject({ spending: 30, laidOut: 90, kept: 1970 });
    const back = txn("b", "2026-11-09", 90, "Friends", { kind: "Move", to: "person", category: null });
    expect(month([pay, dinner, back])).toMatchObject({ spending: 30, laidOut: 0, kept: 1970 });
  });

  it("the other half of a joint account is never yours laid out", () => {
    expect(month([pay, txn("r", "2026-11-05", -800, "Rent", { account: joint, share: 0.5 })])).toMatchObject({ spending: 400, laidOut: 0, kept: 1600 });
  });

  it("money in that waits for an answer is in no number", () => {
    expect(month([pay, txn("w", "2026-11-05", 500, "Someone", { category: null, needsReview: true, share: 0.5 })])).toMatchObject({ waiting: 500, spending: 0, laidOut: 0, kept: 2000 });
  });

  it("is income − spending to the cent, whatever you put into savings or take out", () => {
    const m = month([pay, txn("a", "2026-11-05", -10.01, "Shop", { share: 0.5 }), txn("s", "2026-11-06", -300, "Savings", { kind: "Move", to: "savings", category: null })]);
    expect(m).toMatchObject({ saved: 300, spending: 5, kept: 1995 });
    expect(month([txn("a", "2026-11-05", -10, "Shop"), txn("s", "2026-11-06", 300, "Savings", { kind: "Move", to: "savings", category: null })])).toMatchObject({ saved: -300, kept: -10 });
    // 10.01 left the account, whatever way the halves were rounded.
    expect(m.spending + m.laidOut).toBeCloseTo(10.01, 5);
  });
});

describe("who a payment app paid", () => {
  it("tells a person from a shop", () => {
    expect(paidToPerson("Mob.pay*Maija Virtanen")).toBe(true);
    expect(paidToPerson("MOBILEPAY*KIOSKI OY")).toBe(false);
    expect(paidToPerson("MOB.PAY*BOOKSHOP")).toBe(false);
    expect(paidToPerson("Maija Virtanen")).toBe(false);
  });
  it("each payee is its own merchant", () => {
    expect(merchantKey("Mob.pay*Maija Virtanen")).not.toBe(merchantKey("Mob.pay*Pekka Korhonen"));
  });
});

describe("fixed costs", () => {
  const months = ["2026-08", "2026-09", "2026-10", "2026-11"];
  it("finds the rent when the landlord also charges a small bill", () => {
    const rows = months.flatMap((m, i) => [txn(`r${i}`, `${m}-18`, -1000, "To Kodit Oy", { category: "Housing" }), txn(`w${i}`, `${m}-02`, -20 - i * 3, "To Kodit Oy", { category: "Housing" })]);
    expect(findRecurring(rows, "2026-11-30")).toMatchObject([{ amount: 1000, hits: 4, nextDate: "2026-12-18" }]);
    // The same landlord paid by card or invoice instead of a transfer stays one fixed cost.
    const moved = [...rows, txn("r9", "2026-12-18", -1010, "Kodit Oy", { category: "Housing" })];
    expect(findRecurring(moved, "2026-12-20")).toMatchObject([{ amount: 1010, hits: 5, lastDate: "2026-12-18" }]);
  });

  it("shows a shop with two names once, under the category of its last charge", () => {
    const rows = [
      ...months.slice(0, 2).map((m, i) => txn(`a${i}`, `${m}-19`, -22, "Fonia", { category: "Shopping" })),
      ...months.slice(2).map((m, i) => txn(`b${i}`, `${m}-19`, -22, "PTL*Fonia Mobiili", { category: "Bills" })),
    ];
    const rec = (merchant: string, status: string, lastDate: string) => ({ id: merchant, merchant, name: merchant, amount: 22, amountSeen: 22, category: "Shopping", lastDate, nextDate: null, hits: 3, status }) as any;
    const s = summarizeSubscriptions([rec("fonia", "active", "2026-09-19"), rec(merchantKey("PTL*Fonia Mobiili"), "suggested", "2026-11-19")], rows, "2026-11-30");
    expect(s.items).toMatchObject([{ status: "active", category: "Bills" }]);
    expect(s.items[0]!.charges).toHaveLength(4);
    expect(s.monthlyTotal).toBe(22);
  });
});

describe("a subscription whose bank text gained a word", () => {
  const months = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11"];
  const rec = (merchant: string, amount: number, status = "active") => ({ id: merchant, merchant, name: merchant, amount, amountSeen: amount, category: "Bills", lastDate: null, nextDate: null, hits: 5, status }) as any;
  const rows = months.map((m, i) => txn(`t${i}`, `${m}-05`, -20, i ? "Telco Mobile" : "Telco", { category: "Bills" }));

  it("keeps charging", () => {
    const s = summarizeSubscriptions([rec("telco", 20)], rows, "2026-11-30");
    expect(s.items).toMatchObject([{ quiet: false, lastDate: "2026-11-05", nextDate: "2026-12-05" }]);
    expect(s.items[0]!.charges).toHaveLength(5);
    expect(s.monthlyTotal).toBe(20);
  });

  it("leaves alone a separate business and a payment with its own entry", () => {
    const more = [...rows, ...months.map((m, i) => txn(`n${i}`, `${m}-20`, -60, "Telco Internet", { category: "Bills" })), txn("u", "2026-11-10", -20, "Uber", {}), txn("e", "2026-11-12", -20, "Uber *eats", {})];
    const s = summarizeSubscriptions([rec("telco", 20), rec("telco internet", 60), rec("uber", 20)], more, "2026-11-30");
    expect(Object.fromEntries(s.items.map((i) => [i.merchant, i.charges.length]))).toEqual({ telco: 5, "telco internet": 5, uber: 1 });
    // One you dismissed stays out, and doesn't come back under the other's name.
    expect(summarizeSubscriptions([rec("telco", 20), rec("telco internet", 60, "dismissed")], more, "2026-11-30").items.map((i) => i.charges.length)).toEqual([5]);
  });
});

describe("renaming a category", () => {
  it("renames a fixed cost that wasn't charged lately", async () => {
    const db = await testDb();
    const store = neonStore(db, {} as any);
    await store.import([line("f", "2026-09-01", -22, "Fonia", { category: "Phone" })]);
    await db.query(`insert into things (type, key, name, data) values ('merchant', 'fonia', 'Fonia', '{"recurring": {"amount": 22, "amountSeen": 22, "status": "active", "category": "Phone"}}')`);
    await store.categories.rename("Phone", "Bills");
    expect((await store.recurring.list())[0]!.category).toBe("Bills");
  });
});

describe("filing on its own", () => {
  const setup = async () => {
    const store = neonStore(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    const asked: any[] = [];
    let category = "Groceries";
    const f = (async (_u: string, init: any) => {
      const { payments } = JSON.parse(JSON.parse(init.body).messages[1].content);
      asked.push(...payments);
      return chatReply(JSON.stringify({ answers: payments.map((p: any) => ({ id: p.id, kind: "Spend", category: p.receipt ? "Shopping" : category, confidence: 0.95, reason: "x" })) }));
    }) as unknown as typeof fetch;
    const today = "2026-12-10";
    const run = () => runStep(dbStore(store.db), "model", { ask: aiAsker({ apiKey: "k", model: "m", fetch: f }), today });
    // The categories the model may pick from are the ones already in use.
    await store.import(["Groceries", "Shopping", "Household"].map((c, i) => line(`seed${i}`, "2026-08-01", -1, `Seed ${"ABC"[i]}`, { category: c })));
    const rows = () => store.rows.list({ from: "2026-09-01", to: today });
    return { store, asked, run, rows };
  };
  const open = { category: null, needsReview: true };

  it("a guess is not evidence for the next guess", async () => {
    const { store, asked, run } = await setup();
    await store.import(["2026-09-01", "2026-09-08", "2026-09-15"].map((d, i) => line(`k${i}`, d, -5, "KULMAPUOTI", open)));
    expect(await run()).toMatchObject({ byModel: 3 });
    await store.import([line("k9", "2026-09-22", -5, "KULMAPUOTI", open)]);
    expect(await run()).toMatchObject({ byHistory: 0, byModel: 1 });
    // Rows of one merchant are one question, and all take its answer.
    expect(asked).toHaveLength(2);
  });

  it("leaves money to a person for you", async () => {
    const { store, asked, run, rows } = await setup();
    await store.import([line("p", "2026-09-01", -50, "Mob.pay*Maija Virtanen", open)]);
    await run();
    expect(asked).toHaveLength(0);
    expect((await rows())[0]!.needsReview).toBe(true);
  });

  it("never offers a rule about a person, as it does about a shop", async () => {
    const { store, rows } = await setup();
    await store.import([1, 2].flatMap((d) => [line(`p${d}`, `2026-09-0${d}`, -50, "Mob.pay*Maija Virtanen", open), line(`s${d}`, `2026-09-0${d}`, -5, "SUURMARKET", open)]));
    const offers = [];
    for (const r of await rows()) {
      await store.rows.update(r.id, { kind: "Spend", category: "Shopping", needsReview: false });
      offers.push(await store.rules.offer(r.id));
    }
    expect(offers.filter(Boolean).map((r) => r!.merchant)).toEqual(["suurmarket"]);
  });

  it("asks once more when a receipt arrives after a guess, never over your own answer", async () => {
    const { store, asked, run, rows } = await setup();
    await store.import([line("m1", "2026-09-01", -50, "SUURMARKET", open), line("m2", "2026-09-02", -60, "SUURMARKET", open)]);
    await run();
    const [a, b] = (await rows()).sort((x, y) => x.date.localeCompare(y.date));
    await store.rows.update(b!.id, { category: "Household" });
    for (const r of [a!, b!]) await store.receipts.save({ date: r.date, ledgerRow: r.id, items: [{ item: "Headphones", price: 50, discount: false, subCategory: "Electronics" }] as any, replace: false, store: "Suurmarket", rowName: "Suurmarket – Headphones" });
    asked.length = 0;
    await run();
    await run();
    expect(asked.map((p) => p.id)).toEqual([a!.id]);
    const after = await rows();
    expect(after.find((r) => r.id === a!.id)!.category).toBe("Shopping");
    expect(after.find((r) => r.id === b!.id)!.category).toBe("Household");
  });
});

describe("a rule saved under an older merchant key", () => {
  it("still files its merchant", async () => {
    const db = await testDb();
    await db.query(`insert into judgments (subject_type, subject_id, field, value, by) values ('merchant', 'to ruska', 'rule', '{"id": "r1", "kind": "Spend", "category": "Housing", "share": null}', 'you')`);
    const store = neonStore(db, {} as any);
    const { kind: _k, category: _c, share: _s, needsReview: _n, ...raw } = line("a", "2026-09-01", -900, "To Ruska Oy");
    await store.import([raw]);
    expect(await runStep(dbStore(db), "rules")).toMatchObject({ decided: 1 });
    expect((await store.rows.list({ from: "2026-09-01", to: "2026-09-30" }))[0]).toMatchObject({ category: "Housing", needsReview: false });
  });
});
