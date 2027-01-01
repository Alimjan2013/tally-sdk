import type { LedgerStore } from "../src/sqlite/ledger";
import { decideBankRow } from "../src/core/rules";
import { chargesOf } from "../src/core/subscriptions";
import { chatReply } from "./helpers/openai";
import { beforeEach, describe, expect, it } from "vitest";
import { aiAsker, decisionsRequest } from "../src/core/engine/engine";
import { historyFor } from "../src/core/steps/model";
import { findRecurring, findRenamed } from "../src/core/report";
import { findCandidates } from "../src/core/receipts";
import { docWindow, merchantFit, pickRow, refFound, scoreRows } from "../src/core/engine/receipt-match";
import type { Txn } from "../src/core/report";
import type { LedgerRow } from "../src/core/types";
import { storeOf, testDb } from "./helpers/db";
import { runStep } from "../src/core/pipeline";
import { line, txn as aTxn } from "./helpers/rows";

const txn = (id: string, date: string, amountHome: number, name: string, extra: Partial<Txn> = {}) => aTxn(id, date, amountHome, name, { account: "Business", receiptItems: 0, ...extra });

const row = (importId: string, date: string, amount: number, name: string, extra: Partial<LedgerRow> = {}) => line(importId, date, amount, { name, ...extra });

describe("receipt matching by score (#76)", () => {
  it("links the Phone Co invoice dated 11-14 to the charge on 11-19, not the same amount on the joint account", () => {
    const rows = [txn("telco", "2026-11-19", -26, "PTL*Phone Co"), txn("mp", "2026-11-22", -26, "MobilePay", { account: "Our Home" })];
    const doc = { date: "2026-11-14", total: 26, store: "Phone Co Oy", kind: "invoice" as const };
    const scored = scoreRows(rows, doc);
    expect(scored[0].id).toBe("telco");
    expect(scored[0].why).toContain("same merchant");
    expect(pickRow(scored)?.row.id).toBe("telco");
    // Also when the document's kind wasn't saved (documents from before this change).
    expect(pickRow(scoreRows(rows, { ...doc, kind: null }))?.row.id).toBe("telco");
  });

  it("picks the subscription whose merchant matches when two have the same amount", () => {
    const rows = [txn("spotify", "2026-11-03", -10.99, "Spotify P2A9C1"), txn("netflix", "2026-11-04", -10.99, "NETFLIX.COM")];
    const pick = pickRow(scoreRows(rows, { date: "2026-11-03", total: 10.99, store: "Spotify AB", kind: "invoice" }));
    expect(pick?.row.id).toBe("spotify");
  });

  it("asks when two payments fit equally", () => {
    const rows = [txn("a", "2026-11-03", -12, "Kiosk"), txn("b", "2026-11-03", -12, "Cafe")];
    expect(pickRow(scoreRows(rows, { date: "2026-11-03", total: 12, store: "Something", kind: "receipt" }))).toBeNull();
  });

  it("still links the one exact payment for a shop receipt, as before", () => {
    const rows = [txn("a", "2026-11-05", -23.47, "K MARKET KAMPPI"), txn("b", "2026-11-05", -9, "Alepa")];
    expect(pickRow(scoreRows(rows, { date: "2026-11-04", total: 23.47, store: "Lidl", kind: "receipt" }))?.row.id).toBe("a");
  });

  it("uses the reference number, the due date and the booking window", () => {
    expect(refFound("RF18 1234 5678", "Tilisiirto RF18 12345678 Kodit")).toBe(true);
    expect(merchantFit("Phone Co Oy", "PTL*Phone Co")).toBe(1);
    expect(merchantFit("Lidl", "Prisma")).toBe(0);
    expect(docWindow({ date: "2026-11-01", kind: "invoice", dueDate: "2026-11-20" })).toEqual({ from: "2026-10-29", to: "2026-11-27" });
    const rows = [txn("rent", "2026-11-20", -1040, "Tilisiirto Kodit RF18 12345678")];
    const s = scoreRows(rows, { date: "2026-11-01", total: 1040, store: "Kodit", kind: "invoice", dueDate: "2026-11-20", ref: "RF18 1234 5678" });
    expect(s[0].why).toEqual(expect.arrayContaining(["reference number matches", "paid on the due date"]));
    // A row that already has a document, or is outside the window, is left out.
    expect(scoreRows([txn("x", "2026-11-19", -26, "Phone", { receiptItems: 1 })], { date: "2026-11-14", total: 26, kind: "invoice" })).toEqual([]);
    expect(scoreRows([txn("x", "2026-11-25", -26, "Phone")], { date: "2026-11-14", total: 26, kind: "receipt" })).toEqual([]);
  });
});

describe("a document in another currency", () => {
  const doc = { date: "2026-11-03", total: 100, currency: "USD", store: "Shop", kind: "receipt" as const };
  it("isn't the same amount as a payment in that currency of another amount", () => {
    const rows = [txn("other", "2026-11-03", -92, "Shop", { origAmount: -102, origCurrency: "USD" })];
    expect(scoreRows(rows, { ...doc, rate: 0.92 })[0]?.exact ?? false).toBe(false);
    expect(findCandidates(rows, doc.date, 100, 8, { currency: "USD", rate: 0.92 })[0]!.exact).toBe(false);
  });
  it("money back is found by its converted amount too", () => {
    const rows = [txn("refund", "2026-11-03", 92, "Shop")];
    expect(findCandidates(rows, doc.date, -100, 8, { currency: "USD", rate: 0.92 })[0]).toMatchObject({ id: "refund", exact: true });
  });
  it("a shop is known by a Chinese name of two characters", () => {
    expect(merchantFit("盒马", "盒马 上海店")).toBeGreaterThan(0);
  });
});

describe("recurring payments", () => {
  it("finds a monthly subscription, not the grocery shop", () => {
    const rows = [
      ...["2026-08-03", "2026-09-03", "2026-10-03", "2026-11-03"].map((d, i) => txn(`s${i}`, d, -10.99, "Spotify P1234", { category: "Subscriptions" })),
      ...["2026-08-01", "2026-08-09", "2026-09-02", "2026-10-05", "2026-11-07"].map((d, i) => txn(`l${i}`, d, -20 - i * 7, "Lidl")),
    ];
    const found = findRecurring(rows, "2026-11-30");
    expect(found.map((f) => f.merchant)).toEqual(["spotify"]);
    expect(found[0]).toMatchObject({ amount: 10.99, nextDate: "2026-12-03", hits: 4 });
    // Stopped 3 months ago: not recurring any more.
    expect(findRecurring(rows, "2027-03-01")).toEqual([]);
  });
});

describe("recurring payments the bank or the shop makes hard to see", () => {
  const plan = (id: string, date: string, name: string, amount = -20, extra = {}) => txn(id, date, amount, name, { category: "Subscriptions", ...extra });

  it("finds one plan beside a big purchase and a first bill twice as high, and leaves both out of its charges", () => {
    const rows = [plan("a", "2026-08-11", "Telco", -19), plan("b", "2026-10-09", "Telco", -10), plan("p", "2026-11-05", "Telco", -900), plan("c", "2026-11-07", "Telco", -10), plan("d", "2026-12-12", "PTL*Telco Oyj / Mobile", -10)];
    expect(findRecurring(rows, "2026-12-31").map((f) => [f.merchant, f.amount])).toEqual([["telco", 10]]);
    expect(chargesOf(rows, "telco", 10).map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(chargesOf([...rows, plan("s", "2026-07-11", "Telco", -1)], "telco", 10).map((c) => c.id)).toEqual(["a", "b", "c"]);
    // Three visits at one price with many others between them are no plan.
    expect(findRecurring([...rows, ...[1, 2, 3, 4].map((n) => plan(`x${n}`, `2026-09-0${n}`, "Telco", -30 - n * 9))], "2026-12-31")).toEqual([]);
  });

  it("guesses a new name only when date, price and category go on", () => {
    const old = [plan("a", "2026-10-28", "Penbot"), plan("b", "2026-11-28", "Penbot")];
    expect(findRenamed([...old, plan("c", "2026-12-27", "Inkworks* Penbot Sub")], "2026-12-31")).toMatchObject([{ merchant: "inkworks", was: "penbot", wasName: "Penbot", hits: 3, nextDate: "2027-01-27" }]);
    const no = (...more: any[]) => expect(findRenamed([...old, ...more], "2026-12-31")).toEqual([]);
    no(plan("c", "2026-12-27", "Inkworks", -25));
    no(plan("c", "2026-12-10", "Inkworks"));
    no(plan("c", "2026-12-27", "Inkworks", -20, { category: "Shopping" }));
    no(plan("c", "2026-12-27", "Inkworks"), plan("d", "2026-12-28", "Penbot"));
    // Two old names fit: which one is anyone's guess.
    no(plan("c", "2026-12-27", "Inkworks"), plan("e", "2026-10-28", "Paperly"), plan("f", "2026-11-28", "Paperly"));
  });
});

describe("history", () => {
  it("guesses from earlier rows of the same merchant", () => {
    const rows = [txn("a", "2026-10-01", -5, "ALEPA KAMPPI", { category: "Groceries" }), txn("b", "2026-10-08", -6, "Alepa Kamppi", { category: "Groceries" })];
    expect(historyFor(rows, txn("n", "2026-11-01", -7, "ALEPA KAMPPI", { needsReview: true }))).toMatchObject({ category: "Groceries", count: 2, agree: 1 });
    const odd = rows.map((r) => ({ ...r, category: "Food | drink" }));
    expect(historyFor(odd, txn("n", "2026-11-01", -7, "ALEPA KAMPPI", { needsReview: true }))).toMatchObject({ kind: "Spend", category: "Food | drink" });
  });
});

describe("engine on the Neon store", () => {
  let store: LedgerStore;
  beforeEach(async () => {
    store = storeOf(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
  });

  const openRow = (id: string, date: string, amount: number, name: string, extra: Partial<LedgerRow> = {}) => row(id, date, amount, name, { category: null, needsReview: true, ...extra });

  /** A fake model: answers with what `answer` returns for each payment. */
  const fakeAi = (answer: (p: any) => { kind: string; category: string | null; confidence: number; reason: string }) => {
    const calls: any[] = [];
    const f = (async (_url: string, init: any) => {
      const payload = JSON.parse(JSON.parse(init.body).messages[1].content);
      calls.push(payload);
      const answers = payload.payments.map((p: any) => ({ id: p.id, ...answer(p) }));
      return chatReply(JSON.stringify({ answers }));
    }) as unknown as typeof fetch;
    return { ai: { apiKey: "k", model: "m", fetch: f }, calls };
  };

  it("tells the model what was bought, so one shop can sell two sorts of thing", async () => {
    await store.import([row("seed", "2026-10-02", -4, "Corner Books"), row("seed2", "2026-10-03", -4, "Cafe Corner", { category: "Restaurants" }), ...[["m1", "Noodles"], ["m2", "Noodles"], ["m3", "Rice"], ["m4", undefined]].map(([id, item]) => openRow(id!, "2026-11-02", -6, "BIG PLATFORM", { item }))]);
    const { ai, calls } = fakeAi((p) => ({ kind: "Spend", category: p.item === "Noodles" ? "Restaurants" : "Groceries", confidence: p.item ? 0.95 : 0.5, reason: "-" }));
    expect(await runStep(storeOf(store.db).store, "model", { ask: aiAsker(ai), today: "2026-11-30" })).toMatchObject({ byModel: 3, suggested: 1 });
    expect(calls[0].payments.map((p: any) => p.item).sort()).toEqual(["Noodles", "Rice", null]);
    const asked = decisionsRequest("m", [{ ...txn("a", "2026-11-02", -6, "BIG PLATFORM"), item: "Noodles" }], ["Groceries"], {}, new Map());
    expect(asked.questions[0]!.instructions).toContain("in the shop's words: Noodles");
  });

  describe("a receipt on an open payment", () => {
    const burger = { items: [{ item: "Double beef burger", price: 11.95, discount: false, subCategory: "Other" }, { item: "Discount", price: -1, discount: true, subCategory: "Other" }], store: "Burger Place", total: 11.95, note: "Takeout burger at the airport", docKind: "receipt" };
    const answer = (p: any) => ({ kind: "Spend", category: /burger/.test(p.receipt ?? "") ? "Restaurants" : "Shopping", confidence: p.receipt ? 0.97 : 0.6, reason: "-" });
    const now = new Date().toISOString().slice(0, 10);
    const seed = () => store.import([row("s1", now, -4, "Cafe Corner", { category: "Restaurants" }), row("s2", now, -9, "Corner Books", { category: "Shopping" }), openRow("b", now, -11.95, "TRAVEL HOST OY")]);
    const payment = async () => (await store.rows.list({ from: now, to: now })).find((r) => (r.bankName ?? r.name) === "TRAVEL HOST OY")!;
    const model = (ai: any) => runStep(storeOf(store.db).store, "model", { ask: aiAsker(ai) });

    it("is filed by what was bought, also when the shop's name says something else and it was asked about before", async () => {
      await seed();
      const { ai, calls } = fakeAi(answer);
      expect(await model(ai)).toMatchObject({ suggested: 1 });
      const saved = await store.receipts.save({ date: now, ...burger });
      await store.receipts.link(saved.receiptId!, (await payment()).id);
      expect(await model(ai)).toMatchObject({ byModel: 1 });
      expect(calls[1].payments[0]).toMatchObject({ bankText: "TRAVEL HOST OY", receipt: "Burger Place: Takeout burger at the airport. Items: Double beef burger" });
      expect(await payment()).toMatchObject({ category: "Restaurants", needsReview: false });
    });

    it("the link's Undo takes the answer back too: it came from that receipt", async () => {
      await seed();
      const { ai } = fakeAi(answer);
      const saved = await store.receipts.save({ date: now, ...burger });
      const { batch } = await store.receipts.link(saved.receiptId!, (await payment()).id);
      await model(ai);
      await store.decisions.undo(batch);
      expect(await payment()).toMatchObject({ category: null, needsReview: true, receiptItems: 0 });
    });

    it("removing the receipt does the same, and putting it back asks again", async () => {
      await seed();
      const { ai } = fakeAi(answer);
      const saved = await store.receipts.save({ date: now, ledgerRow: (await payment()).id, ...burger });
      if ("conflict" in saved) throw new Error("conflict");
      await model(ai);
      await store.receipts.remove({ receiptId: saved.receiptId });
      expect(await payment()).toMatchObject({ category: null, needsReview: true });
      await store.receipts.restore([saved.receiptId]);
      await model(ai);
      expect(await payment()).toMatchObject({ category: "Restaurants", needsReview: false });
    });

    it("what you answered yourself stays when the receipt goes", async () => {
      await seed();
      const { ai } = fakeAi(answer);
      const saved = await store.receipts.save({ date: now, ledgerRow: (await payment()).id, ...burger });
      if ("conflict" in saved) throw new Error("conflict");
      await model(ai);
      await store.rows.update((await payment()).id, { kind: "Spend", category: "Shopping", needsReview: false });
      await store.receipts.remove({ receiptId: saved.receiptId });
      expect(await payment()).toMatchObject({ category: "Shopping", needsReview: false });
    });
  });

  it("files from earlier rows, applies sure model answers and keeps unsure ones as suggestions", async () => {
    await store.import([
      ...["2026-09-01", "2026-10-01", "2026-10-15"].map((d, i) => row(`alepa${i}`, d, -5, "ALEPA KAMPPI")),
      row("cafe0", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }),
      openRow("alepa-new", "2026-11-02", -6, "ALEPA KAMPPI"),
      openRow("kiosk", "2026-11-03", -3, "R-KIOSKI 123"),
      openRow("odd", "2026-11-04", -40, "XYZ HOLDINGS"),
      row("partner", "2026-11-05", -50, "Partner Name", { needsReview: true, category: null, notes: "Paid to partner: shared cost or gift?", about: "person-out" }),
    ]);
    const { ai, calls } = fakeAi((p) =>
      /KIOSKI/.test(p.bankText) ? { kind: "Spend", category: "Groceries", confidence: 0.93, reason: "R-Kioski is a kiosk chain." } : { kind: "Spend", category: "Restaurants", confidence: 0.4, reason: "Unclear." },
    );
    const res = await runStep(storeOf(store.db).store, "model", { ask: aiAsker(ai), today: "2026-11-30" });
    expect(res).toMatchObject({ byHistory: 1, byModel: 1, suggested: 1 });
    // The partner payment is a question about people: never sent to the model.
    expect(calls[0].payments.map((p: any) => p.bankText).sort()).toEqual(["R-KIOSKI 123", "XYZ HOLDINGS"]);
    const rows = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const by = (n: string) => rows.find((r) => r.name === n)!;
    expect(by("ALEPA KAMPPI")).toMatchObject({ category: "Groceries", needsReview: false });
    expect(by("R-KIOSKI 123")).toMatchObject({ category: "Groceries", needsReview: false });
    expect(by("XYZ HOLDINGS").needsReview).toBe(true);
    const sug = await store.decisions.suggestions();
    expect(sug[by("XYZ HOLDINGS").id]).toMatchObject({ category: "Restaurants", confidence: 0.4, step: "model" });

    // Asked once: the next run doesn't ask about the unsure row again.
    await runStep(storeOf(store.db).store, "model", { ask: aiAsker(ai), today: "2026-11-30" });
    expect(calls).toHaveLength(1);

    // Undo the model's answer: the row is back in the Inbox as it was.
    const auto = await store.decisions.recent();
    const model = auto.find((a) => a.step === "model")!;
    expect(model.row?.name).toBe("R-KIOSKI 123");
    await store.decisions.undo(model.id);
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).find((r) => r.name === "R-KIOSKI 123")).toMatchObject({ needsReview: true, category: null });
    await expect(store.decisions.undo(model.id)).rejects.toThrow(/Already/);
  });

  it("offers a rule after the same answer twice, and saves nothing until you say yes", async () => {
    await store.import([openRow("a", "2026-11-02", -6, "GC MARKET 1"), openRow("b", "2026-11-09", -8, "GC Market 2"), openRow("c", "2026-11-12", -9, "GC MARKET")]);
    const rows = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const [r1, r2] = rows.filter((r) => r.name !== "GC MARKET");
    await store.rows.update(r1.id, { kind: "Spend", category: "Groceries", needsReview: false });
    expect(await store.rules.offer(r1.id)).toBeNull();
    // An answer you took back (Undo) doesn't count.
    await store.rows.update(r2.id, { kind: "Spend", category: "Groceries", needsReview: false });
    await store.rows.update(r2.id, { kind: "Spend", category: null, needsReview: true });
    expect(await store.rules.offer(r1.id)).toBeNull();
    await store.rows.update(r2.id, { kind: "Spend", category: "Groceries", needsReview: false });
    const offer = await store.rules.offer(r2.id);
    expect(offer).toEqual({ merchant: "gc market", kind: "Spend", category: "Groceries", share: null, times: 2 });
    expect(await store.rules.list()).toEqual([]);
    // No: not asked again, also not about a longer name of the same shop. Undo asks again.
    const { batch } = await store.rules.decline(offer!.merchant);
    expect(await store.rules.offer(r2.id)).toBeNull();
    const [long] = await store.rows.list({ from: "2026-11-12", to: "2026-11-12" });
    await store.rows.update(long!.id, { kind: "Spend", category: "Groceries", needsReview: false });
    expect(await store.rules.offer(long!.id)).toBeNull();
    await store.undo(batch);
    expect(await store.rules.offer(r2.id)).toMatchObject({ times: 3 });
    // Yes: covered, so nothing left to ask. A rule you removed is a no as well.
    const old = await store.rules.save(offer!);
    expect((await store.rules.list())[0]).toMatchObject({ merchant: "gc market", source: "you" });
    expect(await store.rules.offer(r2.id)).toBeNull();
    const changed = await store.rules.save({ ...offer!, category: "Household" });
    await store.undo(changed.batch);
    expect((await store.rules.list())[0]).toMatchObject({ id: old.id, category: "Groceries" });
    const gone = await store.rules.delete(old.id);
    expect(await store.rules.offer(r2.id)).toBeNull();
    // Undo of the removal brings the rule back; undo of the yes asks again.
    await store.undo(gone!.batch);
    expect(await store.rules.list()).toHaveLength(1);
    await store.undo(old.batch);
    expect(await store.rules.offer(r2.id)).toMatchObject({ times: 3 });
  });

  it("offers no rule for payments of an event, and doesn't count them", async () => {
    await store.import([openRow("a", "2026-11-02", -6, "GC MARKET 1"), openRow("b", "2026-11-09", -8, "GC Market 2"), openRow("c", "2026-11-12", -9, "GC MARKET 3")]);
    const [a, b, c] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const trip = await store.trips.create({ name: "Lapland", from: "2026-11-01", to: "2026-11-10" } as any);
    await store.rows.update(a!.id, { kind: "Spend", category: "Travel", trip: trip.id, needsReview: false } as any);
    await store.rows.update(b!.id, { kind: "Spend", category: "Travel", needsReview: false });
    expect(await store.rules.offer(a!.id)).toBeNull();
    expect(await store.rules.offer(b!.id)).toBeNull();
    await store.rows.update(c!.id, { kind: "Spend", category: "Travel", needsReview: false });
    expect(await store.rules.offer(c!.id)).toMatchObject({ times: 2 });
  });

  it("links a waiting invoice by score, records why, offers suggestions, and undoes the link", async () => {
    const items = [{ item: "Phone plan", price: 26, discount: false, subCategory: "Services" }];
    const saved = await store.receipts.save({ date: "2026-11-14", ledgerRow: null, items, replace: false, store: "Phone Co Oy", total: 26, note: "Mobile subscription November", docKind: "invoice" });
    await store.import([row("telco", "2026-11-19", -26, "PTL*Phone Co", { account: "Business" }), row("mp", "2026-11-22", -26, "MobilePay", { account: "Our Home", share: 0.5 })]);
    const res = await runStep(storeOf(store.db).store, "receipts", { fetch: store.fetch });
    expect(res.linked).toHaveLength(1);
    expect(res.linked[0]).toMatch(/PTL\*Phone Co.*same merchant/);
    const telco = (await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).find((r) => r.amountHome === -26 && r.account === "Business")!;
    expect(telco).toMatchObject({ receiptItems: 1, name: "Phone Co Oy – Mobile subscription November" });
    const [dec] = await store.decisions.recent();
    expect(dec).toMatchObject({ step: "receipt", result: { link: saved.receiptId } });

    await store.decisions.undo(dec.id);
    const back = (await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).find((r) => r.id === telco.id)!;
    expect(back).toMatchObject({ receiptItems: 0, name: "PTL*Phone Co", notes: "" });
    const waiting = await store.receipts.waiting();
    expect(waiting[0].suggestions[0].id).toBe(telco.id);
    // You pick the payment yourself.
    const mine = await store.receipts.link(saved.receiptId!, telco.id);
    expect(mine.row).toMatchObject({ receiptItems: 1, name: "Phone Co Oy – Mobile subscription November" });
    // And take that back: the payment is as it was, the invoice waits again.
    await store.decisions.undo(mine.batch);
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).find((r) => r.id === telco.id)).toMatchObject({ receiptItems: 0, name: "PTL*Phone Co", notes: "", needsReview: telco.needsReview });
    expect((await store.receipts.waiting()).map((w) => w.receipt.receiptId)).toEqual([saved.receiptId]);
  });

  it("tracks recurring payments", async () => {
    await store.import(["2026-08-03", "2026-09-03", "2026-10-03", "2026-11-03"].map((d, i) => row(`s${i}`, d, -10.99, "Spotify P1234", { category: "Subscriptions" })));
    await runStep(storeOf(store.db).store, "recurring", { today: "2026-11-30" });
    await runStep(storeOf(store.db).store, "recurring", { today: "2026-11-30" });
    const [r] = await store.recurring.list();
    expect(r).toMatchObject({ merchant: "spotify", amount: 10.99, amountSeen: 10.99, status: "suggested", nextDate: "2026-12-03" });
  });

  it("your rule for a shop goes before a word list that knows it too", () => {
    const know: any = { accounts: [{ name: "Everyday" }], people: {}, rules: [{ id: "r", when: {}, then: { kind: "Spend", category: "@merchant", review: "noCategory" } }], unpaired: [], categories: [["cloudly|streamly", "Subscriptions"]], savings: [], tags: { apart: [], everyday: [] }, currency: "EUR" };
    const line = (name: string): any => ({ importId: name, account: "Everyday", date: "2026-12-01", name, amount: -5, amountHome: -5, currency: "EUR", fee: 0, bankType: "" });
    const rules: any = [{ merchant: "cloudly", kind: "Spend", category: "Development", share: null }];
    const of = (name: string) => (decideBankRow(line(name), know, rules) as any).row;
    expect(of("Cloudly")).toMatchObject({ category: "Development", needsReview: false });
    expect(of("Streamly")).toMatchObject({ category: "Subscriptions", needsReview: false });
  });

  it("asks once whether a new name is the same payment, and takes either answer back", async () => {
    await store.import([["a", "2026-10-28", "Penbot"], ["b", "2026-11-28", "Penbot"], ["c", "2026-12-27", "Inkworks* Penbot Sub"]].map(([id, d, n]) => row(id!, d!, -20, n!, { category: "Subscriptions" })));
    const run = (today = "2026-12-31") => runStep(storeOf(store.db).store, "recurring", { today });
    await run();
    await run();
    const [r] = await store.recurring.list();
    expect(r).toMatchObject({ merchant: "inkworks", name: "Penbot", also: ["penbot"], status: "suggested", hits: 3 });
    expect((await store.recurring.summary("2026-12-31")).items).toMatchObject([{ name: "Penbot", charges: [{}, {}, {}], monthly: 20 }]);
    await store.recurring.set(r!.id, { status: "dismissed" });
    await run();
    expect(await store.recurring.list()).toMatchObject([{ status: "dismissed" }]);
    expect((await store.recurring.list())[0]!.also).toBeUndefined();
    await store.recurring.set(r!.id, { status: "active" });
    expect(await store.recurring.list()).toMatchObject([{ status: "active", also: ["penbot"] }]);
    // The next charge counts on under the new name.
    await store.import([row("d", "2027-01-27", -20, "Inkworks* Penbot Sub", { category: "Subscriptions" })]);
    await run("2027-01-28");
    expect(await store.recurring.list()).toMatchObject([{ status: "active", hits: 4, also: ["penbot"] }]);
  });

  it("follows a payment you mark yourself, keeps your word on it, and forgets it again", async () => {
    await store.import([row("a", "2026-10-03", -30, "Odd Club", { category: "Health" }), row("b", "2026-11-20", -34, "Odd Club", { category: "Health" })]);
    const [b] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(await store.recurring.setFor(b!.id, { status: "active", every: "month" })).toEqual({ before: null });
    await store.import([row("c", "2026-12-22", -36, "Odd Club", { category: "Health" })]);
    await runStep(storeOf(store.db).store, "recurring", { today: "2026-12-31" });
    expect(await store.recurring.list()).toMatchObject([{ merchant: "odd club", status: "active", amount: 36, lastDate: "2026-12-22" }]);
    await store.categories.save("Health", { fixed: true });
    expect(await store.recurring.summary("2026-12-31")).toMatchObject({ monthlyTotal: 36, subscriptions: { monthly: 0 }, fixedCosts: { monthly: 36 }, items: [{ fixed: true, charges: [{}, {}, {}] }], upcoming: [{ amount: 36 }, {}] });
    expect(await store.recurring.setFor(b!.id, { status: null })).toEqual({ before: { status: "active", every: "month" } });
    expect(await store.recurring.list()).toEqual([]);
  });

  it("records who decided: the rows' own decision ('import'), your rules in the pipeline ('rule')", async () => {
    await store.rules.save({ merchant: "prisma", kind: "Spend", category: "Groceries", share: null });
    const { kind: _k, category: _c, share: _s, needsReview: _n, ...prisma } = row("b", "2026-11-03", -7, "Prisma");
    await store.import([row("a", "2026-11-02", -6, "Lidl"), prisma, openRow("c", "2026-11-04", -8, "Unknown")]);
    expect(await runStep(storeOf(store.db).store, "rules")).toMatchObject({ decided: 1 });
    const steps = await store.db.query("select distinct by from judgments where batch is not null and subject_type = 'fact' order by by");
    expect(steps.map((s) => s.by)).toEqual(["import", "rule"]);
  });
});

describe("Decisions API", () => {
  it("reads choice answers in the shapes the docs show", async () => {
    const { readChoice } = await import("../src/core/engine/engine");
    expect(readChoice({ type: "choice", name: "x", choice: "Groceries", probabilities: { "Groceries": 0.93, "Restaurants": 0.05 } })).toEqual({ value: "Groceries", p: 0.93, next: { value: "Restaurants", p: 0.05 } });
    expect(readChoice({ type: "choice", name: "x", probabilities: [{ value: "Health", probability: 0.6 }, { value: "Fees", probability: 0.4 }] })).toMatchObject({ value: "Health", p: 0.6 });
    expect(readChoice({ type: "choice", name: "x", choice: { value: "Fees", confidence: 0.81 } })).toMatchObject({ value: "Fees", p: 0.81 });
    expect(readChoice({ type: "refusal", name: "x" })).toBeNull();
  });

  it("files with the Decisions API when it is set up, and falls back to the chat model when it fails", async () => {
    const store = storeOf(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.import([
      row("c0", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }),
      row("g0", "2026-10-03", -14, "Lidl"),
      row("k", "2026-11-03", -3, "R-KIOSKI 123", { category: null, needsReview: true }),
      row("x", "2026-11-04", -40, "XYZ HOLDINGS", { category: null, needsReview: true }),
    ]);
    const bodies: any[] = [];
    const f = (async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push({ url, body });
      const answers = body.questions.map((q: any) =>
        /KIOSKI/.test(q.instructions)
          ? { type: "choice", name: q.name, choice: "Groceries", probabilities: { "Groceries": 0.95, "Restaurants": 0.05 } }
          : { type: "choice", name: q.name, choice: "Restaurants", probabilities: { "Restaurants": 0.55, "Groceries": 0.45 } },
      );
      return new Response(JSON.stringify({ model: body.model, answers }));
    }) as unknown as typeof fetch;
    const res = await runStep(storeOf(store.db).store, "model", { ask: aiAsker({ apiKey: "k", decisionsModel: "gpt-6-luna", fetch: f }), today: "2026-11-30" });
    expect(res).toMatchObject({ byModel: 1, suggested: 1 });
    expect(bodies[0].url).toBe("https://api.openai.com/v1/decisions");
    expect(bodies[0].body).toMatchObject({ model: "gpt-6-luna", questions: [{ type: "choice" }, { type: "choice" }] });
    expect(bodies[0].body.questions[0].choices.map((c: any) => c.value)).toContain("Not a purchase");
    const sug = await store.decisions.suggestions();
    expect(Object.values(sug)[0]).toMatchObject({ category: "Restaurants", confidence: 0.55, reason: "Restaurants 55%, next Groceries 45%" });

    // Decisions API down: the chat model answers instead.
    const store2 = storeOf(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store2.import([row("c0", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }), row("k", "2026-11-03", -3, "R-KIOSKI 123", { category: null, needsReview: true })]);
    const f2 = (async (url: string, init: any) => {
      if (url.endsWith("/decisions")) return new Response("nope", { status: 404 });
      const p = JSON.parse(JSON.parse(init.body).messages[1].content);
      return chatReply(JSON.stringify({ answers: p.payments.map((x: any) => ({ id: x.id, kind: "Spend", category: "Restaurants", confidence: 0.5, reason: "?" })) }));
    }) as unknown as typeof fetch;
    const r2 = await runStep(storeOf(store2.db).store, "model", { ask: aiAsker({ apiKey: "k", decisionsModel: "gpt-6-luna", fetch: f2 }), today: "2026-11-30" });
    expect(r2).toMatchObject({ suggested: 1 });
    expect(r2.modelError).toMatch(/decisions 404/);
  });

  it("takes \"Not a purchase\" for an answer: nothing suggested, and nobody asked again", async () => {
    const store = storeOf(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.import([row("c0", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }), row("k", "2026-11-03", -3, "SAVINGS BOX", { category: null, needsReview: true })]);
    const asked: string[] = [];
    const f = (async (url: string, init: any) => {
      asked.push(url.split("/").at(-1)!);
      return Response.json({ answers: JSON.parse(init.body).questions.map((q: any) => ({ type: "choice", name: q.name, choice: "Not a purchase", probabilities: { "Not a purchase": 0.97 } })) });
    }) as unknown as typeof fetch;
    const run = () => runStep(storeOf(store.db).store, "model", { ask: aiAsker({ apiKey: "k", decisionsModel: "d", fetch: f }), today: "2026-11-30" });
    expect(await run()).toMatchObject({ open: 1, byModel: 0, suggested: 0 });
    expect(await run()).toMatchObject({ open: 1, byModel: 0, suggested: 0 });
    expect(asked).toEqual(["decisions"]);
    expect(await store.decisions.suggestions()).toEqual({});
  });
});

it("gives the model shops as examples, never people or what is kept apart, and no account or date", async () => {
  const ledger = storeOf(await testDb());
  await ledger.tell({ categories: [{ name: "Home town", apart: true }] });
  await ledger.import([
    row("a", "2026-11-01", -5, "Corner Foods", { kind: "Spend", category: "Groceries" }),
    row("b", "2026-11-02", -30, "Mob.pay*Maija Virtanen", { kind: "Spend", category: "Groceries" }),
    row("c", "2026-11-03", -40, "Pekka Korhonen", { kind: "Spend", category: "Groceries", bankType: "TRANSFER" }),
    row("d", "2026-11-04", -50, "Remit Service", { kind: "Spend", category: "Home town" }),
    row("e", "2026-11-05", -7, "Mystery Hut", { needsReview: true }),
  ]);
  let given: Record<string, string[]> = {};
  await runStep(ledger.store, "model", { ask: async (rows, _c, examples) => ((given = examples), { answers: [] }), today: "2026-11-30" });
  expect(given).toEqual({ Groceries: ["corner foods"] });
  const sent = JSON.stringify(decisionsRequest("m", [txn("e", "2026-11-05", -7, "Mystery Hut")], ["Groceries"], given, new Map()));
  expect(sent).not.toMatch(/2026-11-05|Business/);
});
