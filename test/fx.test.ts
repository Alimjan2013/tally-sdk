import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { ingest } from "../src/core/ingest";
import { parseWise } from "../src/core/parsers/wise";
import { foreignValues } from "../src/core/fx";
import type { Fact } from "../src/core/project";
import { createTally, memoryStore } from "../src";
import { SUMMER_HOUSE } from "./helpers/household";
import { tellTally } from "./helpers/know";
import type { RawRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";

const noFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
const newStore = async (me = "Robin Example") => {
  const db = await testDb({ empty: true });
  await tellTally(db, { me: [me] });
  return neonStore(db, { fetch: noFetch });
};
// Lines as the bank sync (Enable Banking) gives them for Wise: types only IN/OUT, the counterparty as the name.
const eb = (id: string, name: string, amount: number, currency = "EUR", date = "2026-12-04", notes?: string): RawRow =>
  ({ importId: `eb|Travel Money|${currency}.${id}`, account: "Travel Money", date, name, amount, currency, amountHome: currency === "EUR" ? amount : null, fee: 0, bankType: notes?.startsWith("FEE-") || name.startsWith("FEE-") ? "FEE" : amount > 0 ? "IN" : "OUT", notes }) as RawRow;
const sum = (rows: { amountHome: number | null }[]) => Math.round(rows.reduce((s, t) => s + (t.amountHome ?? 0), 0) * 100) / 100;

describe("a bank with a EUR and a DKK account (as Wise shows them)", () => {
  it("DKK lines cost what their conversion took; the money sent counts once, the exchange not at all", async () => {
    const store = await newStore();
    await ingest({ store }, [
      eb("TRANSFER-1", "Robin Example", 200, "EUR", "2026-12-04", "TRANSFER-1 Received money from Robin Example"),
      eb("BALANCE-2", "BALANCE-2 Converted 200.00 EUR to 1,480.00 DKK (fee: 1.00 EUR)", -199),
      eb("FEE-BALANCE-2", "FEE-BALANCE-2 Wise Charges for: BALANCE-2", -1),
      eb("BALANCE-2", "BALANCE-2 Converted 200.00 EUR to 1,480.00 DKK", 1480, "DKK"),
      eb("FEE-TRANSFER-3", "Travel Money", -15, "DKK", "2026-12-04", "FEE-TRANSFER-3 Wise Charges for: TRANSFER-3"),
      eb("TRANSFER-3", "Robin Example", -1465, "DKK", "2026-12-04", "TRANSFER-3 Sent money to Robin Example (fee: 15.00 DKK)"),
    ]);
    const rows = await store.rows.list({ from: "2026-12-01", to: "2026-12-31" });
    const dkk = (n: string) => rows.find((t) => t.name.startsWith(n) && t.origCurrency === "DKK")!;
    expect(dkk("Robin Example")).toMatchObject({ amountHome: -196.98, kind: "Spend", category: SUMMER_HOUSE, needsReview: false });
    expect(dkk("Travel Money")).toMatchObject({ amountHome: -2.02, kind: "Spend", category: "Fees", needsReview: false });
    expect(dkk("BALANCE-2")).toMatchObject({ amountHome: 199, kind: "Move" });
    // Spending: what was sent plus both fees, 200 euros in all.
    expect(sum(rows.filter((t) => t.kind === "Spend"))).toBe(-200);
  });

  it("a DKK line with no conversion before it keeps no EUR value and asks for review", async () => {
    const store = await newStore();
    await ingest({ store }, [eb("TRANSFER-1", "Robin Example", -100, "DKK")]);
    expect((await store.rows.list({ from: "2026-12-01", to: "2026-12-31" }))[0]).toMatchObject({ amountHome: null, needsReview: true });
  });

  it("a conversion that comes in later values the line it paid for", async () => {
    const store = await newStore();
    await ingest({ store }, [eb("TRANSFER-1", "Robin Example", -700, "DKK")]);
    await ingest({ store }, [eb("BALANCE-2", "BALANCE-2 Converted 100.00 EUR to 700.00 DKK (fee: 0.50 EUR)", -99.5)]);
    expect((await store.rows.list({ from: "2026-12-01", to: "2026-12-31" })).find((t) => t.origCurrency === "DKK")).toMatchObject({ amountHome: -99.5 });
  });

  it("the statement CSVs are valued the same way, the conversion fee apart", async () => {
    const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");
    const store = await newStore("Matti Meikalainen"); // the name in the statement fixtures
    await ingest({ store }, [...parseWise(load("wise-dkk.csv")), ...parseWise(load("wise-eur.csv"))]);
    const day = (await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).filter((t) => t.date === "2026-11-18");
    expect(day.find((t) => t.origCurrency === "DKK")).toMatchObject({ amountHome: -398, kind: "Spend" });
    expect(sum(day.filter((t) => t.kind === "Spend"))).toBe(-400);
  });
});

describe("first in, first out", () => {
  const fact = (id: string, date: string, text: string, amount: number, currency = "DKK", extra: Record<string, unknown> = {}): Fact => ({
    id, type: "bank", source: "import", externalId: id, account: "Travel Money", date, amount: currency === "EUR" ? amount : null, currency: "EUR", created: "",
    data: { bankText: text, origAmount: amount, origCurrency: currency, ...extra },
  });
  const value = (facts: Fact[]) => foreignValues(facts, (f) => f.amount);

  it("spends the oldest DKK first, and a lot spent in full adds up to what it cost", () => {
    const v = value([
      fact("c1", "2026-10-01", "Converted 100.00 EUR to 700.00 DKK", -100, "EUR"),
      fact("c2", "2026-11-01", "Converted 100.00 EUR to 800.00 DKK", -100, "EUR"),
      fact("a", "2026-10-02", "Shop", -300),
      fact("b", "2026-11-02", "Shop", -600), // 400 from the first lot, 200 from the second
      fact("c", "2026-11-03", "Shop", -600), // the rest of the second lot
    ]);
    expect([v.get("a"), v.get("b"), v.get("c")]).toEqual([-42.86, -82.14, -75]);
    expect(-(v.get("a")! + v.get("b")! + v.get("c")!)).toBeCloseTo(200, 6);
  });

  it("counts the conversion fee apart (a statement row of its own) and never values more DKK than was bought", () => {
    const v = value([
      fact("c1", "2026-10-01", "Converted 500.00 EUR to 3,500.00 DKK", -500, "EUR", { fee: 2.5 }),
      fact("a", "2026-10-01", "Sent money", -3500),
      fact("b", "2026-10-05", "Shop", -10),
      fact("in", "2026-10-06", "Money from a friend", 50),
      fact("d", "2026-10-07", "Shop", -20),
    ]);
    expect(v.get("a")).toBe(-497.5);
    expect(v.get("b")).toBeNull(); // no DKK bought for it
    expect(v.get("in")).toBeNull(); // not bought with euros: tally doesn't know what it is worth
    expect(v.get("d")).toBeNull();
  });
});

describe("an account kept in another currency", () => {
  const dkk = (id: string, amount: number, date: string, name = "Shop", currency = "DKK") =>
    ({ importId: id, account: "Cabin", date, name, amount, currency, fee: 0, bankType: "" }) as RawRow;
  /** 7.00 DKK per euro on Friday 4 December, 8.00 on Monday the 7th; nothing on the weekend. */
  const setup = async () => {
    const asked: string[] = [];
    const net = { up: true };
    const f = (async (u: string) => {
      asked.push(String(u));
      return net.up ? new Response(JSON.stringify({ rates: { "2026-12-04": { DKK: 7 }, "2026-12-07": { DKK: 8 } } })) : new Response("", { status: 503 });
    }) as unknown as typeof fetch;
    const tally = createTally({ store: memoryStore(), fetch: f, today: () => "2026-12-20" });
    await tally.tell({
      people: [{ name: "Robin", relation: "me", aliases: ["Robin Example"] }],
      accounts: [{ name: "Travel Money" }, { name: "Cabin", currency: "DKK" }],
      rules: [{ id: "exchange", when: { name: "^converted" }, then: { kind: "Move", to: "@account" } }, { id: "own", when: { mentionsAny: ["me"] }, then: { kind: "Move" } }, { id: "spend", when: { account: "Cabin", direction: "out" }, then: { kind: "Spend", category: "Food" } }],
    });
    const rows = async () => Object.fromEntries((await tally.rows.list()).map((t) => [`${t.account} ${t.date} ${t.name}`, t]));
    return { tally, asked, net, rows };
  };

  it("values each line at its day's rate, the last one published on a weekend, in one request, and asks only once", async () => {
    const { tally, asked, rows } = await setup();
    await tally.import([dkk("a", -70, "2026-12-04", "A"), dkk("b", -70, "2026-12-04", "B"), dkk("c", -80, "2026-12-07", "C")]);
    await tally.run();
    const r = await rows();
    expect([r["Cabin 2026-12-04 A"].amountHome, r["Cabin 2026-12-04 B"].amountHome, r["Cabin 2026-12-07 C"].amountHome]).toEqual([-10, -10, -10]);
    expect(asked).toEqual(["https://api.frankfurter.dev/v1/2026-11-24..2026-12-07?base=EUR&symbols=DKK"]);
    expect((await tally.report("2026-12"))?.spending).toBe(30);
    await tally.run();
    expect(asked).toHaveLength(1);
  });

  it("waits when there is no rate, and gets its value on a later run", async () => {
    const { tally, net, rows } = await setup();
    net.up = false;
    await tally.import([dkk("a", -70, "2026-12-04", "A")]);
    await tally.run();
    expect((await rows())["Cabin 2026-12-04 A"].amountHome).toBeNull();
    net.up = true;
    await tally.run();
    expect((await rows())["Cabin 2026-12-04 A"].amountHome).toBe(-10);
  });

  it("money you change and send there is a move: it pairs by its own amount, though each side is worth something else at home", async () => {
    const { tally, rows } = await setup();
    await tally.import([
      { importId: "x", account: "Travel Money", date: "2026-12-04", name: "Converted 100.00 EUR to 720.00 DKK", amount: -100, currency: "EUR", fee: 0, bankType: "" } as RawRow,
      { importId: "y", account: "Travel Money", date: "2026-12-04", name: "Robin Example", amount: -720, currency: "DKK", fee: 20, bankType: "" } as RawRow,
      dkk("in", 700, "2026-12-04", "Robin Example"),
      dkk("s", -70, "2026-12-07", "Shop"),
    ]);
    await tally.run();
    const r = await rows();
    const [out, into] = [r["Travel Money 2026-12-04 Robin Example"], r["Cabin 2026-12-04 Robin Example"]];
    expect([out.amountHome, into.amountHome]).toEqual([-100, 100]);
    expect([out.matched, into.matched, into.needsReview]).toEqual([true, true, false]);
    expect((await tally.report("2026-12"))?.spending).toBe(8.75);
  });
});
