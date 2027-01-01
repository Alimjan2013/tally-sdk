/** What a model reads never holds a personal detail tally can recognise, and the answer has it back (core/mask.ts). */
import { describe, expect, it } from "vitest";
import { askChoices } from "../src/core/ai";
import { aiAsker } from "../src/core/engine/engine";
import { codesFor, forOutsideAi, masker, namesOf, personCode } from "../src/core/mask";
import { runStep } from "../src/core/pipeline";
import type { LedgerRow } from "../src/core/types";
import { chatReply } from "./helpers/openai";
import { storeOf, testDb } from "./helpers/db";

const row = (importId: string, date: string, amount: number, name: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, date, name, amount, currency: "EUR", amountHome: amount, fee: 0, account: "Everyday", bankType: "Card Payment", kind: "Spend", category: "Groceries", share: 1, needsReview: false, ...extra,
});

const PEOPLE = [
  { name: "Matti", relation: "me" as const, aliases: ["VIRTANEN MATTI JUHANI", "王小明"] },
  { name: "Liisa Mäkinen", relation: "partner" as const, aliases: [] },
  { name: "North Homes Oy", relation: "other" as const, aliases: [] },
];
const names = namesOf(PEOPLE);
const mask = (s: string) => masker(names).mask(s);

describe("personal details in text", () => {
  it.each([
    ["Hi Matti, thanks for your order", "Hi <PERSON_1>, thanks for your order"],
    ["Dear Robin Example,\nyour parcel", "Dear <PERSON_1>,\nyour parcel"],
    ["Paid by Matti Virtanen", "Paid by <PERSON_1> <PERSON_2>"],
    ["LIISA MAKINEN", "<PERSON_1>"],
    ["给王小明的生日蛋糕", "给<PERSON_1>的生日蛋糕"],
    ["rent to North Homes Oy", "rent to <PERSON_1>"],
    ["收货人：李样例 13800000000", "收货人：<PERSON_1> <NUMBER_1>"],
    ["Write to robin@example.com today", "Write to <EMAIL_1> today"],
    ["Call +358 40 000 0000", "Call <PHONE_1>"],
    ["Call 040 000 0000 or 040-0000000", "Call <PHONE_1> or <PHONE_2>"],
    ["Call (555) 555-0100", "Call <PHONE_1>"],
    ["电话 138 0000 0000", "电话 <PHONE_1>"],
    ["Account FI00 1111 1111 1111 11", "Account <NUMBER_1>"],
    ["Card 4111 1111 1111 1111", "Card <NUMBER_1>"],
    ["Order 305-1111111-1111111", "Order <NUMBER_1>"],
    ["Order no: AB12CD, booking reference: XKQWPZ", "Order no: <NUMBER_1>, booking reference: <NUMBER_2>"],
    ["Viitenumero: 11 11111 11111", "Viitenumero: <NUMBER_1>"],
    ["订单号：6200000000001234", "订单号：<NUMBER_1>"],
    ["Deliver to: Example Street 1 B 2, 00000 Town\nLamp 20.00", "Deliver to: <ADDRESS_1>\nLamp 20.00"],
    ["Ship to:\nRobin Example\nExample Street 1\n00000 Town\nOrder total: EUR 39.90", "Ship to:\n<ADDRESS_1>\n<ADDRESS_2>\n<ADDRESS_3>\nOrder total: EUR 39.90"],
    ["Example Oy 1111111", "Example Oy <NUMBER_1>"],
    ["Bus OYJ 1111111", "Bus OYJ <NUMBER_1>"],
    ["Sent to Esimerkkikatu 12 B 34", "Sent to <ADDRESS_1>"],
    ["Apteekki, Esimerkkiaukio 1, 00100 Helsinki", "Apteekki, <ADDRESS_1>"],
    ["Hotel Example, ref QWXZKV", "Hotel Example, ref <NUMBER_1>"],
    ["PNR QWXZKV", "PNR <NUMBER_1>"],
    ["BOOKING AMSTERDAM, REF SALARY", "BOOKING AMSTERDAM, REF SALARY"],
    ["ref market day", "ref market day"],
    ["Sent to 12 Baker Street", "Sent to <ADDRESS_1>"],
    ["Hotel, Calle Mayor 5", "Hotel, <ADDRESS_1>"],
    ["送到示例市样例区幸福路12号3单元501室", "<ADDRESS_1>"],
  ])("%s", (text, masked) => {
    const m = masker(names);
    expect(m.mask(text)).toBe(masked);
    expect(m.restore(masked)).toBe(text);
  });

  it.each([
    "R-KIOSKI 123",
    "PTL*CORNER FOODS 0042",
    "2 x Oat milk 1 l   3.00  1.50  4.50",
    "YHTEENSÄ 1 234,56 EUR",
    "Total: 1500000 KRW",
    "TOTAL 1500000.00",
    "¥1500000",
    "KRW 1500000",
    "1 000 000 000",
    "2026-11-02 12:45, 02.11.2026, 02-11-2026, 20261102",
    "2026-11-02T12:45:00Z",
    "card *1111",
    "**** **** **** 1111",
    "ALIPAY",
    "MATTILA PIZZA",
    "美团 南京西路12号店 拿铁咖啡 大杯",
    "iPhone 16 Pro 256GB USB-C 20W",
    "Cable 5 m, 10 pcs, 12345",
    "Order type: delivery",
    "Dear Customer, thank you",
    "Account: Everyday",
    "Hotel, 3-7 May, 2 guests",
    "Bus 14:30 - 16:45 platform 12",
    "0f8fad5b-d9cb-469f-a165-111111111111",
  ])("leaves %s", (text) => expect(mask(text)).toBe(text));

  it("gives one detail one placeholder, and puts it back wherever the answer has it", () => {
    const m = masker(names);
    expect(m.mask({ a: "robin@example.com", b: ["robin@example.com and liisa@example.com"] })).toEqual({ a: "<EMAIL_1>", b: ["<EMAIL_1> and <EMAIL_2>"] });
    expect(m.restore({ "<EMAIL_2>": 1, x: ["to EMAIL_1", "<EMAIL_9>"] })).toEqual({ "liisa@example.com": 1, x: ["to robin@example.com", "<EMAIL_9>"] });
  });

  it("stays quick on text made to slow it down", () => {
    const start = Date.now();
    for (const c of ["a", "1 ", "市", "路", "Rue a ", "Order ", "a@", "0-", "address\nx\n"]) mask(c.repeat(20_000 / c.length));
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it("doesn't take a relation for a name", () => {
    expect(masker(namesOf([{ name: "Me", relation: "me", aliases: [] }])).mask("Give me a payment")).toBe("Give me a payment");
  });
});

describe("what the AI model gets", () => {
  it("the Decisions API gets placeholders, and its answer reads as if it had the names", async () => {
    let sent = "";
    const f = (async (_: string, init: any) => {
      sent = init.body;
      return Response.json({ answers: [{ name: "r1", choice: JSON.parse(sent).questions[0].choices[0].value }] });
    }) as unknown as typeof fetch;
    const body = { model: "m", input: "Pick one.", questions: [{ type: "choice", name: "r1", instructions: "Bank text: MATTI 4111111111111111", choices: [{ value: "Gifts for Matti", description: "x" }] }] };
    const { data } = await askChoices({ apiKey: "k", fetch: f, names: async () => names }, body);
    expect(sent).not.toMatch(/matti|4111/i);
    expect(sent).toContain("copy the placeholder exactly");
    expect(data.answers[0]).toEqual({ name: "r1", choice: "Gifts for Matti" });
  });

  it("the pipeline's model step hides the people you told tally about", async () => {
    const store = storeOf(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.people.create({ name: "Liisa", relation: "friend", aliases: ["LIISA ESIMERKKI"] });
    await store.import([row("c", "2026-10-02", -4, "Cafe Corner", { category: "Restaurants" }), row("k", "2026-11-03", -30, "FLOWERS 24", { category: null, needsReview: true, item: "Roses for Liisa Esimerkki" })]);
    let sent = "";
    const f = (async (_: string, init: any) => {
      sent = init.body;
      const p = JSON.parse(JSON.parse(sent).messages[1].content).payments[0];
      return chatReply(JSON.stringify({ answers: [{ id: p.id, kind: "Spend", category: "Restaurants", confidence: 0.5, reason: p.item }] }));
    }) as unknown as typeof fetch;
    await runStep(storeOf(store.db).store, "model", { ask: aiAsker({ apiKey: "k", model: "m", fetch: f }), today: "2026-11-30" });
    expect(sent).toContain("FLOWERS 24");
    expect(sent).not.toMatch(/liisa|esimerkki/i);
    expect(Object.values(await store.decisions.suggestions())[0]).toMatchObject({ reason: "Roses for Liisa Esimerkki" });
  });

  it("a receipt's text goes out without them, and what is saved has them", async () => {
    const store = storeOf(await testDb(), { fetch: (async () => new Response("{}", { status: 500 })) as any });
    await store.people.create({ name: "Liisa", relation: "friend", aliases: [] });
    let sent = "";
    const f = (async (_: string, init: any) => {
      sent = init.body;
      const ref = /Booking reference: (\S+)/.exec(JSON.parse(sent).messages[1].content[0]?.text ?? JSON.parse(sent).messages[1].content)![1];
      return chatReply(JSON.stringify({ kind: "booking", summary: `Hotel for <PERSON_1>, ref ${ref}`, incoming: false, store: "Hotel Example", date: "2026-11-02", currency: "EUR", total: 90, reference: ref, dueDate: null, paidOtherwise: [], items: [{ item: "Hotel", original: "Hotel", price: 90, discount: false, subCategory: "Travel" }] }));
    }) as unknown as typeof fetch;
    const res = await store.autoReceipt({ apiKey: "k", fetch: f }, "Hotel Example\nHi Liisa,\nBooking reference: AB12CD\n2026-11-02\nTotal 90.00 EUR");
    expect(sent).not.toMatch(/liisa|AB12CD/i);
    expect(res.status).toBe("waiting");
    expect(JSON.stringify(await store.receipts.waiting())).toContain("Hotel for Liisa, ref AB12CD");
  });
});

describe("forOutsideAi: for a reader whose answer can't be put back", () => {
  const id = (n: number) => `${n}b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10`;
  const person = (n: number, name: string, relation: "me" | "friend" | "other" = "friend", aliases: string[] = []) => ({ id: id(n), name, relation, aliases });
  const people = codesFor([person(1, "Liisa Esimerkki", "friend", ["LIISA M ESIMERKKI"]), person(2, "Matti Esimerkki"), person(3, "Olli Omistaja", "me"), person(4, "Nordic Travel", "other"), person(5, "王小明")], ["Travel"]);
  const [liisa, matti, , nordic, ming] = [1, 2, 3, 4, 5].map((n) => personCode(id(n)));
  const matti0 = personCode(id(1));
  const out = <T>(v: T) => forOutsideAi(v, people);

  it("keeps shops, dates, amounts and ids, and the end of a long number", () => {
    const kept = { id: id(0), at: "2026-11-30T10:15:20.123Z", day: "2026-11-30", name: "Corner Foods", price: "¥1,234.50", n: 12345678901234, none: null, yes: true };
    expect(out(kept)).toEqual(kept);
    expect(out("Hotel Example, ref QWXZKV")).toBe("Hotel Example, ref [number]");
    expect(out(["card 4111 1111 1111 1234", { to: "liisa@example.test" }])).toEqual(["card …1234", { to: "[email]" }]);
  });

  it("a person is one code, however they are written", () => {
    expect(liisa).toMatch(/^Person-[A-Z]{6}$/);
    for (const name of ["Liisa Esimerkki", "ESIMERKKI LIISA", "liisa m esimerkki", "Liisa"]) expect(out(`Dinner with ${name}!`)).toBe(`Dinner with ${liisa}!`);
    expect(out("给王小明的红包")).toBe(`给${ming}的红包`);
    expect(out(`To Liisa Esimerkki FI00 1111 1111 1111 11`)).toBe(`To ${liisa} …1111`);
    expect(out(out("Liisa"))).toBe(liisa);
    expect(out({ by_category: { "Gifts for Matti": 1 } })).toEqual({ by_category: { [`Gifts for ${matti}`]: 1 } });
  });

  it("however a bank spells it, and what it prints around it", () => {
    const c = codesFor([person(1, "Matti", "friend", ["MATTI MAEKINEN"]), person(2, "Jörg Özil"), person(6, "Maya", "friend", ["Clean App", "李小明 DS."]), person(3, "Olli", "me", ["OLLI OMISTAJA"])], [], (n) => !/app/i.test(n));
    const o = (s: string) => forOutsideAi(s, c);
    for (const name of ["Matti Mäkinen", "MAKINEN", "Matti Juhani Mäkinen", "Matti M", "Matti M."]) expect(o(`To ${name} · rent`)).toBe(`To ${matti0} · rent`);
    expect(o("JOERG OEZIL")).toBe(personCode(id(2)));
    expect(o("App Store, 李小明")).toBe(`App Store, ${personCode(id(6))}`);
    expect(o("发给Niki (nn) · 跨境-来自Ollimar OMISTAJA · 来自招商银行")).toBe("发给[person] · 跨境-来自[the user] · 来自招商银行");
  });

  it("the user, a name two people share, and one nobody knows", () => {
    expect(out("From Olli Omistaja")).toBe("From [the user]");
    expect(out("Esimerkki family")).toBe("[person] family");
    expect(out("Recipient: Aino Tuntematon")).toBe("Recipient: [person]");
  });

  it("a word of a name only the bank gives doesn't hide a category", () => {
    expect(out(["Travel", "Nordic Travel", "Nordic"])).toEqual(["Travel", nordic, nordic]);
  });
});
