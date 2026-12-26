import { chatReply } from "./helpers/openai";
import { dbStore } from "../src/core/db/core";
import { beforeEach, describe, expect, it } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { aiAsker, decisionsRequest } from "../src/core/engine/engine";
import { historyFor } from "../src/core/steps/model";
import { findRecurring } from "../src/core/report";
import { findCandidates } from "../src/core/receipts";
import { docWindow, merchantFit, pickRow, refFound, scoreRows } from "../src/core/engine/receipt-match";
import type { Txn } from "../src/core/report";
import type { LedgerRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";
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

describe("history", () => {
  it("guesses from earlier rows of the same merchant", () => {
    const rows = [txn("a", "2026-10-01", -5, "ALEPA KAMPPI", { category: "Groceries" }), txn("b", "2026-10-08", -6, "Alepa Kamppi", { category: "Groceries" })];
    expect(historyFor(rows, txn("n", "2026-11-01", -7, "ALEPA KAMPPI", { needsReview: true }))).toMatchObject({ category: "Groceries", count: 2, agree: 1 });
    const odd = rows.map((r) => ({ ...r, category: "Food | drink" }));
    expect(historyFor(odd, txn("n", "2026-11-01", -7, "ALEPA KAMPPI", { needsReview: true }))).toMatchObject({ kind: "Spend", category: "Food | drink" });
  });
});

describe("engine on the Neon store", () => {
  let store: ReturnType<typeof neonStore>;
  beforeEach(async () => {
    store = neonStore(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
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
    expect(await runStep(dbStore(store.db), "model", { ask: aiAsker(ai), today: "2026-11-30" })).toMatchObject({ byModel: 3, suggested: 1 });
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
    const model = (ai: any) => runStep(dbStore(store.db), "model", { ask: aiAsker(ai) });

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
    const res = await runStep(dbStore(store.db), "model", { ask: aiAsker(ai), today: "2026-11-30" });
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
    await runStep(dbStore(store.db), "model", { ask: aiAsker(ai), today: "2026-11-30" });
    expect(calls).toHaveLength(1);

    // Undo the model's answer: the row is back in the Inbox as it was.
    const auto = await store.decisions.recent();
    const model = auto.find((a) => a.step === "model")!;
    expect(model.row?.name).toBe("R-KIOSKI 123");
    await store.decisions.undo(model.id);
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).find((r) => r.name === "R-KIOSKI 123")).toMatchObject({ needsReview: true, category: null });
    await expect(store.decisions.undo(model.id)).rejects.toThrow(/Already/);
  });

  it("learns a rule after the same answer twice", async () => {
    await store.import([openRow("a", "2026-11-02", -6, "GC MARKET 1"), openRow("b", "2026-11-09", -8, "GC Market 2"), openRow("c", "2026-11-12", -9, "GC MARKET")]);
    const rows = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const [r1, r2] = rows.filter((r) => r.name !== "GC MARKET");
    await store.rows.update(r1.id, { kind: "Spend", category: "Groceries", needsReview: false });
    expect(await store.rules.learn(r1.id)).toBeNull();
    // An answer you took back (Undo) doesn't count.
    await store.rows.update(r2.id, { kind: "Spend", category: "Groceries", needsReview: false });
    await store.rows.update(r2.id, { kind: "Spend", category: null, needsReview: true });
    expect(await store.rules.learn(r1.id)).toBeNull();
    await store.rows.update(r2.id, { kind: "Spend", category: "Groceries", needsReview: false });
    const rule = await store.rules.learn(r2.id);
    expect(rule).toMatchObject({ merchant: "gc market", category: "Groceries", source: "learned" });
    expect((await store.rules.list())[0].source).toBe("learned");
    // Already covered: no second rule.
    expect(await store.rules.learn(r2.id)).toBeNull();
  });

  it("links a waiting invoice by score, records why, offers suggestions, and undoes the link", async () => {
    const items = [{ item: "Phone plan", price: 26, discount: false, subCategory: "Services" }];
    const saved = await store.receipts.save({ date: "2026-11-14", ledgerRow: null, items, replace: false, store: "Phone Co Oy", total: 26, note: "Mobile subscription November", docKind: "invoice" });
    await store.import([row("telco", "2026-11-19", -26, "PTL*Phone Co", { account: "Business" }), row("mp", "2026-11-22", -26, "MobilePay", { account: "Our Home", share: 0.5 })]);
    const res = await runStep(dbStore(store.db), "receipts", { fetch: store.fetch });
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
    await runStep(dbStore(store.db), "recurring", { today: "2026-11-30" });
    await runStep(dbStore(store.db), "recurring", { today: "2026-11-30" });
    const [r] = await store.recurring.list();
    expect(r).toMatchObject({ merchant: "spotify", amount: 10.99, amountSeen: 10.99, status: "suggested", nextDate: "2026-12-03" });
  });

  it("records who decided: the rows' own decision ('import'), your rules in the pipeline ('rule')", async () => {
    await store.rules.save({ merchant: "prisma", kind: "Spend", category: "Groceries", share: null });
    const { kind: _k, category: _c, share: _s, needsReview: _n, ...prisma } = row("b", "2026-11-03", -7, "Prisma");
    await store.import([row("a", "2026-11-02", -6, "Lidl"), prisma, openRow("c", "2026-11-04", -8, "Unknown")]);
    expect(await runStep(dbStore(store.db), "rules")).toMatchObject({ decided: 1 });
    const steps = await store.db.query("select distinct by from judgments where batch is not null order by by");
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
    const store = neonStore(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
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
    const res = await runStep(dbStore(store.db), "model", { ask: aiAsker({ apiKey: "k", decisionsModel: "gpt-6-luna", fetch: f }), today: "2026-11-30" });
    expect(res).toMatchObject({ byModel: 1, suggested: 1 });
    expect(bodies[0].url).toBe("https://api.openai.com/v1/decisions");
    expect(bodies[0].body).toMatchObject({ model: "gpt-6-luna", questions: [{ type: "choice" }, { type: "choice" }] });
    expect(bodies[0].body.questions[0].choices.map((c: any) => c.value)).toContain("Not a purchase");
    const sug = await store.decisions.suggestions();
    expect(Object.values(sug)[0]).toMatchObject({ category: "Restaurants", confidence: 0.55, reason: "Restaurants 55%, next Groceries 45%" });

    // Decisions API down: the chat model answers instead.
    const store2 = neonStore(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store2.import([row("c0", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }), row("k", "2026-11-03", -3, "R-KIOSKI 123", { category: null, needsReview: true })]);
    const f2 = (async (url: string, init: any) => {
      if (url.endsWith("/decisions")) return new Response("nope", { status: 404 });
      const p = JSON.parse(JSON.parse(init.body).messages[1].content);
      return chatReply(JSON.stringify({ answers: p.payments.map((x: any) => ({ id: x.id, kind: "Spend", category: "Restaurants", confidence: 0.5, reason: "?" })) }));
    }) as unknown as typeof fetch;
    const r2 = await runStep(dbStore(store2.db), "model", { ask: aiAsker({ apiKey: "k", decisionsModel: "gpt-6-luna", fetch: f2 }), today: "2026-11-30" });
    expect(r2).toMatchObject({ suggested: 1 });
    expect(r2.modelError).toMatch(/decisions 404/);
  });

  it("takes \"Not a purchase\" for an answer: nothing suggested, and nobody asked again", async () => {
    const store = neonStore(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.import([row("c0", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }), row("k", "2026-11-03", -3, "SAVINGS BOX", { category: null, needsReview: true })]);
    const asked: string[] = [];
    const f = (async (url: string, init: any) => {
      asked.push(url.split("/").at(-1)!);
      return Response.json({ answers: JSON.parse(init.body).questions.map((q: any) => ({ type: "choice", name: q.name, choice: "Not a purchase", probabilities: { "Not a purchase": 0.97 } })) });
    }) as unknown as typeof fetch;
    const run = () => runStep(dbStore(store.db), "model", { ask: aiAsker({ apiKey: "k", decisionsModel: "d", fetch: f }), today: "2026-11-30" });
    expect(await run()).toMatchObject({ open: 1, byModel: 0, suggested: 0 });
    expect(await run()).toMatchObject({ open: 1, byModel: 0, suggested: 0 });
    expect(asked).toEqual(["decisions"]);
    expect(await store.decisions.suggestions()).toEqual({});
  });
});
