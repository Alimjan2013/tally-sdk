import { chatReply } from "./helpers/openai";
import { runStep } from "../src/core/pipeline";
import { describe, expect, it } from "vitest";
import { demoReceipt, findCandidates, readReceipt, tidy, validateSave } from "../src/core/receipts";
import { itemsSum, parseSharedBy, scaleTo, fxRate, shareFor } from "../src/core/steps/receipts";
import type { Txn } from "../src/core/report";
import type { LedgerRow } from "../src/core/types";
import { txn as aTxn } from "./helpers/rows";
import { storeOf, testDb } from "./helpers/db";

/** A tally store on an in-memory Postgres; `fetch` answers exchange-rate calls. */
const dbStore = async (fetch: typeof globalThis.fetch = (async () => new Response("{}", { status: 500 })) as any) => storeOf(await testDb(), { fetch });
const bankRow = (importId: string, date: string, amountHome: number, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, account: "Everyday", date, name: "Greengrocer", amount: amountHome, currency: "EUR", amountHome, fee: 0, bankType: "Card Payment", kind: "Spend", category: null, share: 1, needsReview: false, ...extra,
});

const txn = (id: string, date: string, amountHome: number, extra: Partial<Txn> = {}) => aTxn(id, date, amountHome, `shop ${id}`, { category: "Groceries", ...extra });

describe("findCandidates", () => {
  const rows = [
    txn("far", "2026-11-01", -23.47),
    txn("same-amount-2d", "2026-11-12", -23.47),
    txn("same-amount-0d", "2026-11-10", -23.46),
    txn("other", "2026-11-10", -5.2),
    txn("income", "2026-11-10", 23.47, { kind: "Earn" }),
    txn("transfer", "2026-11-10", -23.47, { kind: "Move" }),
  ];

  it("puts same-amount rows first, closest date first, and skips income, transfers and far-off days", () => {
    const c = findCandidates(rows, "2026-11-10", 23.47);
    expect(c.map((x) => x.id)).toEqual(["same-amount-0d", "same-amount-2d", "other"]);
    expect(c.map((x) => x.exact)).toEqual([true, true, false]);
  });

  it("still lists nearby spending when the receipt has no total", () => {
    expect(findCandidates(rows, "2026-11-10", null).map((x) => x.id)).toEqual(["same-amount-0d", "other", "same-amount-2d"]);
  });
});

describe("findCandidates share", () => {
  it("carries each row's share so a UI can say a joint payment already counts half", () => {
    const c = findCandidates([txn("joint", "2026-11-10", -8.35, { share: 0.5 }), txn("mine", "2026-11-10", -8.35)], "2026-11-10", 8.35);
    expect(Object.fromEntries(c.map((x) => [x.id, x.share]))).toEqual({ joint: 0.5, mine: 1 });
  });
});

describe("tidy", () => {
  it("drops an unreadable date, rounds prices and marks discount lines", () => {
    const r = tidy({
      kind: "receipt",
      summary: " Groceries ",
      incoming: false,
      store: "K-Market",
      date: "31.11.2026",
      currency: "eur",
      total: 3.004,
      items: [
        { item: " Milk ", original: "MAITO", price: 1.2349, discount: false, subCategory: "Dairy" },
        { item: "Discount", original: "PLUSSA-ETU", price: -0.5, discount: false, subCategory: "Dairy" },
      ],
    });
    expect(r.date).toBeNull();
    expect(r.currency).toBe("EUR");
    expect(r.total).toBe(3);
    expect(r.items[0]).toMatchObject({ item: "Milk", price: 1.23 });
    expect(r.items[1].discount).toBe(true);
  });

  describe("partly paid with something no bank shows", () => {
    const line = (item: string, price: number) => ({ item, original: item, price, discount: false, subCategory: "Other" as const });
    const points = { item: "Paid with points", original: "MAKSETTU PISTEILLÄ", amount: 4 };
    const shop = { kind: "receipt" as const, summary: "", incoming: false, store: "Corner Market", date: "2026-11-21", currency: "EUR", total: 10, items: [line("Rice", 7), line("Tea", 3)] };
    const read = (r: object) => tidy({ ...shop, ...r });

    it("is a line of its own, and the total is what the card paid", () => {
      const r = read({ paidOtherwise: [points] });
      expect(r.total).toBe(6);
      expect(r.items.at(-1)).toMatchObject({ item: "Paid with points", price: -4, discount: true });
      expect(itemsSum(r.items)).toBe(6);
      expect(r).not.toHaveProperty("paidOtherwise");
      expect(read({ paidOtherwise: [points, { item: "Paid with a gift card", original: "LAHJAKORTTI", amount: 1.5 }] }).total).toBe(4.5);
      expect(tidy(r)).toEqual(r);
    });

    it("comes off once, also when the model took it off or listed it itself", () => {
      const net = read({ total: 6, paidOtherwise: [points] });
      expect([net.total, itemsSum(net.items)]).toEqual([6, 6]);
      const listed = read({ total: 6, items: [...shop.items, line(points.original, -4)], paidOtherwise: [points] });
      expect([listed.total, itemsSum(listed.items), listed.items.length]).toEqual([6, 6, 3]);
    });

    it("leaves the receipt as printed when no bank paid any of it", () => {
      const r = read({ paidOtherwise: [{ item: "Paid in cash", original: "KÄTEINEN", amount: 10 }] });
      expect([r.total, r.items.length]).toEqual([10, 2]);
    });

    it("works the other way round for a refund", () => {
      const r = read({ total: -10, items: [line("Returned lamp", -10)], paidOtherwise: [points] });
      expect([r.total, itemsSum(r.items)]).toEqual([-6, -6]);
    });

    it("finds its payment after the next bank import", async () => {
      const store = await dbStore();
      const r = read({ paidOtherwise: [points] });
      await store.receipts.save({ date: r.date!, ledgerRow: null, items: r.items, store: r.store, total: r.total, docKind: r.kind });
      await store.import([bankRow("other", "2026-11-21", -10), bankRow("card", "2026-11-21", -6, { name: "Corner Market" })]);
      await runStep(store.store, "receipts", { fetch: store.fetch });
      const rows = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
      expect(rows.filter((x) => x.receiptItems).map((x) => x.amountHome)).toEqual([-6]);
    });
  });

  it("the demo receipt adds up to its total", () => {
    const r = demoReceipt("2026-11-10");
    expect(itemsSum(r.items)).toBe(r.total);
  });
});

describe("validateSave", () => {
  const ok = { date: "2026-11-10", ledgerRow: "00000000-0000-4000-8000-000000000001", items: [{ item: "Milk", price: 1.2, discount: false, subCategory: "Dairy" }] };

  it("accepts a normal request and cleans unknown sub-categories", () => {
    const r = validateSave({ ...ok, items: [{ item: "Thing", price: 2, subCategory: "Toys" }] });
    expect(typeof r).toBe("object");
    if (typeof r === "object") {
      expect(r.items[0].subCategory).toBe("Other");
      expect(r.replace).toBe(false);
    }
  });

  it("rejects bad input", () => {
    expect(validateSave({ ...ok, date: "10.11.2026" })).toMatch(/date/);
    // A due date that is no day would stop the whole Inbox later on.
    for (const dueDate of ["2026-13-01", "2026-02-30"]) expect(validateSave({ ...ok, dueDate })).toMatchObject({ dueDate: undefined });
    expect(validateSave({ ...ok, ledgerRow: "x; drop" })).toMatch(/ledgerRow/);
    expect(validateSave({ ...ok, items: [] })).toMatch(/items/);
    expect(validateSave({ ...ok, items: [{ item: "Milk", price: "1,20" }] })).toMatch(/price/);
  });
});


it("readReceipt sends the photo to the model with a strict JSON schema and returns tidied items", async () => {
  let url = "", sent: any, auth = "";
  const fetch = (async (u: string, init: any) => {
    url = u;
    auth = new Headers(init.headers).get("authorization") ?? "";
    sent = JSON.parse(init.body);
    return chatReply(JSON.stringify(demoReceipt("2026-11-10")));
  }) as any;
  const r = await readReceipt({ apiKey: "sk-test", fetch }, new Uint8Array([1, 2, 3]).buffer, "image/jpeg");
  expect(r.items.length).toBe(8);
  expect(url).toBe("https://api.openai.com/v1/chat/completions");
  expect(auth).toBe("Bearer sk-test");
  expect(sent.model).toBe("gpt-5-mini");
  expect(sent.response_format.json_schema.strict).toBe(true);
  expect(sent.messages[1].content[1].image_url.url).toBe("data:image/jpeg;base64,AQID");
  expect(sent.messages[1].content[1].image_url.detail).toBe("high");
});

it("readReceipt reads several photos of one long receipt together, in order", async () => {
  let sent: any;
  const fetch = (async (_u: string, init: any) => {
    sent = JSON.parse(init.body);
    return chatReply(JSON.stringify(demoReceipt("2026-11-10")));
  }) as any;
  const part = (b: number, type: "image/jpeg" | "image/png") => ({ data: new Uint8Array([b]).buffer, type });
  await readReceipt({ apiKey: "k", fetch }, [part(1, "image/jpeg"), part(2, "image/png"), part(3, "image/jpeg")]);
  const content = sent.messages[1].content;
  expect(content.length).toBe(4);
  expect(content[0].text).toMatch(/3 photos are parts of ONE long receipt/);
  expect(content[0].text).toMatch(/list it only once/);
  expect(content.slice(1).map((c: any) => c.image_url.url)).toEqual(["data:image/jpeg;base64,AQ==", "data:image/png;base64,Ag==", "data:image/jpeg;base64,Aw=="]);
  // One photo in a list is the same as one photo on its own.
  await readReceipt({ apiKey: "k", fetch }, [part(1, "image/jpeg")]);
  expect(sent.messages[1].content[0].text).toBe("Read this document.");
});

it("readReceipt reports the model's errors and bad answers clearly", async () => {
  const err = (async () => new Response(JSON.stringify({ error: { message: "Incorrect API key" } }), { status: 401 })) as any;
  await expect(readReceipt({ apiKey: "x", fetch: err }, new ArrayBuffer(1), "image/png")).rejects.toThrow("AI model 401: Incorrect API key");
  const junk = (async () => chatReply("{\"items\": 5}")) as any;
  await expect(readReceipt({ apiKey: "x", fetch: junk, model: "gpt-x" }, new ArrayBuffer(1), "image/png")).rejects.toThrow(/unexpected answer/);
});






describe("shared by", () => {
  it("parses whole numbers 1..20 from numbers or Shortcut strings", () => {
    expect(parseSharedBy(4)).toBe(4);
    expect(parseSharedBy("3")).toBe(3);
    expect(parseSharedBy(" 2 ")).toBe(2);
    expect(parseSharedBy(0)).toBeUndefined();
    expect(parseSharedBy("many")).toBeUndefined();
    expect(parseSharedBy(50)).toBeUndefined();
    expect(parseSharedBy(undefined)).toBeUndefined();
  });
  it("gives Robin 1/N of the payment", () => {
    expect(shareFor(2)).toBe(0.5);
    expect(shareFor(3)).toBe(1 / 3);
    expect(shareFor(4)).toBe(0.25);
  });
  it("is checked on save and written to the items", () => {
    const base = { date: "2026-11-25", ledgerRow: null, items: [{ item: "Milk", price: 1, discount: false, subCategory: "Dairy" }] };
    expect((validateSave({ ...base, sharedBy: "4" }) as any).sharedBy).toBe(4);
    expect(validateSave({ ...base, sharedBy: "x" })).toBe("sharedBy must be a whole number from 1 to 20");
  });
  it("sets the payment's Share when a waiting receipt is linked", async () => {
    const store = await dbStore();
    await store.receipts.save({ date: "2026-11-25", ledgerRow: null, items: [{ item: "Dish soap", price: 1.75, discount: false, subCategory: "Household" }, { item: "Paper", price: 0.95, discount: false, subCategory: "Household" }], replace: false, store: "PRISMA", total: 2.70, sharedBy: 4 });
    await store.import([bankRow("pay1", "2026-11-26", -2.70)]);
    const res = await runStep(store.store, "receipts", { fetch: store.fetch });
    expect(res.linked[0]).toContain("(shared by 4)");
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0].share).toBe(0.25);
  });
});


describe("other documents and foreign currency", () => {
  const txn = (id: string, amountHome: number, extra: any = {}) => ({ id, date: "2026-11-29", name: id, account: "Travel Money", amountHome, kind: "Spend", category: null, share: 1, needsReview: false, notes: "", matched: false, ...extra });

  it("matches a USD invoice on the bank's original amount", () => {
    const rows = [txn("openai", -7.3, { origAmount: -8, origCurrency: "USD" }), txn("other", -7.3)] as any;
    const c = findCandidates(rows, "2026-11-29", 8, 8, { currency: "USD", rate: 0.95 });
    expect(c.filter((x) => x.exact).map((x) => x.id)).toEqual(["openai"]);
  });

  it("matches a USD invoice on a EUR-only row by exchange rate, within 3%", () => {
    const rows = [txn("card", -7.45), txn("far", -9.5)] as any;
    const c = findCandidates(rows, "2026-11-29", 8, 8, { currency: "USD", rate: 0.95 });
    expect(c.filter((x) => x.exact).map((x) => x.id)).toEqual(["card"]);
  });

  it("matches incoming transfers only when asked", () => {
    const rows = [txn("in", 50, { kind: "Spend" }), txn("out", -50)] as any;
    expect(findCandidates(rows, "2026-11-29", 50, 8, { incoming: true }).filter((x) => x.exact).map((x) => x.id)).toEqual(["in"]);
    expect(findCandidates(rows, "2026-11-29", 50).filter((x) => x.exact).map((x) => x.id)).toEqual(["out"]);
  });

  it("scales prices to the bank's EUR amount, exact to the cent", () => {
    const out = scaleTo([{ price: 5 }, { price: 3 }], 7.31);
    expect(out.reduce((s, i) => s + i.price, 0).toFixed(2)).toBe("7.31");
  });

  it("gets rates into your home currency, 1 for the home currency and null on failure", async () => {
    expect(await fxRate("EUR", "EUR", "2026-11-29")).toBe(1);
    expect(await fxRate("SEK", "SEK", "2026-11-29")).toBe(1);
    const asked: string[] = [];
    const ok = (async (u: string) => (asked.push(u), new Response(JSON.stringify({ rates: { "2026-11-29": { USD: 1.25 } } })))) as any;
    expect(await fxRate("USD", "EUR", "2026-11-29", ok)).toBe(0.8);
    expect(await fxRate("USD", "SEK", "2026-11-29", ok)).toBe(0.8);
    expect(asked[1]).toContain("base=SEK&symbols=USD");
    const bad = (async () => new Response("no", { status: 500 })) as any;
    expect(await fxRate("USD", "EUR", "2026-11-29", bad)).toBeNull();
  });

  it("links a USD invoice in EUR and writes its note on the payment", async () => {
    const read = { kind: "invoice" as const, summary: "OpenAI API credit top-up, card *1111", incoming: false, store: "OpenAI", date: "2026-11-29", currency: "USD", total: 8, items: [{ item: "API credits", original: "$8.00", price: 8, discount: false, subCategory: "Services" }] };
    const store = await dbStore((async () => new Response(JSON.stringify({ rates: { EUR: 0.95 } }))) as any);
    await store.import([bankRow("pay1", "2026-11-29", -7.31, { name: "OpenAI", amount: -8, currency: "USD" })]);
    const r = await store.autoReceipt({ apiKey: "k" }, { read } as any);
    expect(r.status).toBe("linked");
    expect(r.message).toContain("$8.00 (€7.31)");
    const [item] = await store.db.query("select json_extract(data, '$.items[0].price') as price, currency from facts where type = 'document'");
    expect(item).toEqual({ price: 7.31, currency: "USD" });
    expect((await store.rows.list({ from: "2026-11-01", to: "2026-11-30" }))[0].notes).toBe("OpenAI API credit top-up, card *1111");
  });
});

describe("documents without a date", () => {
  it("looks back 30 days and dates the items with the payment", async () => {
    const read = { kind: "booking" as const, summary: "Apartment booking", incoming: false, store: "Booking.com", date: null, currency: "EUR", total: 1640, items: [{ item: "Apartment booking", original: "Total € 1,640.00", price: 1640, discount: false, subCategory: "Travel" }] };
    const store = await dbStore();
    await store.import([bankRow("pay1", "2026-11-20", -1640, { name: "Host Example" }), bankRow("old", "2026-10-20", -1640)]);
    const r = await store.autoReceipt({ apiKey: "k" }, { read } as any, { today: "2026-11-29" });
    expect(r.status).toBe("linked");
    expect(r.payment?.date).toBe("2026-11-20");
    expect(await store.db.query("select date from facts where type = 'document'")).toEqual([{ date: "2026-11-20" }]);
  });

  it("only looks 4 days back when the document has a date", () => {
    const rows = [aTxn("old", "2026-11-20", -10)];
    expect(findCandidates(rows, "2026-11-29", 10).length).toBe(0);
    expect(findCandidates(rows, "2026-11-29", 10, 8, { daysBefore: 30 })[0].exact).toBe(true);
  });
});

describe("receipts saved before that look the same", () => {
  const save = { ledgerRow: null, items: [{ item: "Milk", price: 28.05, discount: false, subCategory: "Dairy" }], replace: false, total: 28.05 };
  it("same total, day and shop; another shop or a removed one doesn't count", async () => {
    const store = await dbStore();
    const saved: any = await store.receipts.save({ ...save, date: "2026-11-21", store: "Corner Market" });
    const found = { receiptId: saved.receiptId, date: "2026-11-21", store: "Corner Market", ledgerRow: null };
    expect(await store.receipts.alike("2026-11-21", 28.05, { store: "CORNER MARKET S.L." })).toEqual([found]);
    expect(await store.receipts.alike("2026-11-21", 28.05)).toEqual([found]);
    expect(await store.receipts.alike("2026-11-21", 28.05, { store: "Laundry Room" })).toEqual([]);
    expect(await store.receipts.alike("2026-11-22", 28.05, { store: "Corner Market" })).toEqual([]);
    expect(await store.receipts.alike("2026-11-29", 28.05, { store: "Corner Market", dateGuessed: true })).toEqual([found]);
    await store.receipts.remove({ receiptId: saved.receiptId });
    expect(await store.receipts.alike("2026-11-21", 28.05)).toEqual([]);
  });
  it("says which payment it is on", async () => {
    const store = await dbStore();
    await store.import([bankRow("pay1", "2026-11-21", -28.05)]);
    const [pay] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    await store.receipts.save({ ...save, date: "2026-11-21", store: "Corner Market", ledgerRow: pay.id });
    expect((await store.receipts.alike("2026-11-21", 28.05)).map((r) => r.ledgerRow)).toEqual([pay.id]);
  });
});

describe("same amount means to the cent", () => {
  it("does not treat 31.10 as the same as 31.25", () => {
    const c = findCandidates([aTxn("prisma", "2026-11-01", -31.25), aTxn("lidl", "2026-10-30", -31.1)], "2026-10-31", 31.25);
    expect(c.filter((x) => x.exact).map((x) => x.id)).toEqual(["prisma"]);
  });
});

describe("edge cases", () => {
  const base = { kind: "receipt" as const, summary: "", incoming: false, store: "S", date: "2026-11-21", currency: "EUR" };
  const line = (price: number) => ({ item: "x", original: "x", price, discount: false, subCategory: "Other" as const });

  it("stores money received as negative, whichever way the model says it", () => {
    const t = tidy({ ...base, kind: "transfer", incoming: true, total: 45, items: [line(45)] });
    expect([t.incoming, t.total, t.items[0].price]).toEqual([true, -45, -45]);
    const refund = tidy({ ...base, total: -1.89, items: [line(-1.89)] });
    expect([refund.incoming, refund.total]).toEqual([true, -1.89]);
  });

  it("drops a date in the future (misread year)", () => {
    expect(tidy({ ...base, date: "2027-11-12", total: 2.54, items: [line(2.54)] }, Date.parse("2026-11-29")).date).toBeNull();
    expect(tidy({ ...base, date: "2026-11-30", total: 2.54, items: [line(2.54)] }, Date.parse("2026-11-29")).date).toBe("2026-11-30");
  });

  it("matches a refund or money received to the incoming bank row", () => {
    const c = findCandidates([aTxn("in", "2026-11-21", 1.89), aTxn("out", "2026-11-21", -1.89)], "2026-11-21", -1.89);
    expect(c.filter((x) => x.exact).map((x) => x.id)).toEqual(["in"]);
  });

  it("keeps money in negative when scaling to the bank amount", () => {
    expect(scaleTo([{ price: -45 }], 45)[0].price).toBe(-45);
  });
});



