import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { ingest } from "../src/core/ingest";
import { parseWise } from "../src/core/parsers/wise";
import { foreignValues } from "../src/core/fx";
import type { Fact } from "../src/core/project";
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
const eb = (id: string, name: string, amount: number, currency = "EUR", date = "2026-12-06", notes?: string): RawRow =>
  ({ importId: `eb|Wise|${currency}.${id}`, account: "Wise", date, name, amount, currency, amountHome: currency === "EUR" ? amount : null, fee: 0, bankType: notes?.startsWith("FEE-") || name.startsWith("FEE-") ? "FEE" : amount > 0 ? "IN" : "OUT", notes }) as RawRow;
// The test household files money sent to yourself in another currency here (its payout rule).
const HOME = "Family abroad";
const sum = (rows: { amountHome: number | null }[]) => Math.round(rows.reduce((s, t) => s + (t.amountHome ?? 0), 0) * 100) / 100;

describe("a bank with a EUR and a CNY account (as Wise shows them)", () => {
  it("CNY lines cost what their conversion took; the money sent counts once, the exchange not at all", async () => {
    const store = await newStore();
    await ingest({ store }, [
      eb("TRANSFER-1", "Robin Example", 300, "EUR", "2026-12-06", "TRANSFER-1 Received money from Robin Example"),
      eb("BALANCE-2", "BALANCE-2 Converted 300.00 EUR to 2,153.69 CNY (fee: 1.40 EUR)", -298.6),
      eb("FEE-BALANCE-2", "FEE-BALANCE-2 Wise Charges for: BALANCE-2", -1.4),
      eb("BALANCE-2", "BALANCE-2 Converted 300.00 EUR to 2,153.69 CNY", 2153.69, "CNY"),
      eb("FEE-TRANSFER-3", "Wise", -20.77, "CNY", "2026-12-06", "FEE-TRANSFER-3 Wise Charges for: TRANSFER-3"),
      eb("TRANSFER-3", "Robin Example", -2132.92, "CNY", "2026-12-06", "TRANSFER-3 Sent money to Robin Example (fee: 20.77 CNY)"),
    ]);
    const rows = await store.rows.list({ from: "2026-12-01", to: "2026-12-31" });
    const cny = (n: string) => rows.find((t) => t.name.startsWith(n) && t.origCurrency === "CNY")!;
    expect(cny("Robin Example")).toMatchObject({ amountHome: -295.72, kind: "Spend", category: HOME, needsReview: false });
    expect(cny("Wise")).toMatchObject({ amountHome: -2.88, kind: "Spend", category: "Fees", needsReview: false });
    expect(cny("BALANCE-2")).toMatchObject({ amountHome: 298.6, kind: "Move" });
    // Spending: what was sent plus both fees, 300 euros in all.
    expect(sum(rows.filter((t) => t.kind === "Spend"))).toBe(-300);
  });

  it("a CNY line with no conversion before it keeps no EUR value and asks for review", async () => {
    const store = await newStore();
    await ingest({ store }, [eb("TRANSFER-1", "Robin Example", -100, "CNY")]);
    expect((await store.rows.list({ from: "2026-12-01", to: "2026-12-31" }))[0]).toMatchObject({ amountHome: null, needsReview: true });
  });

  it("a conversion that comes in later values the line it paid for", async () => {
    const store = await newStore();
    await ingest({ store }, [eb("TRANSFER-1", "Robin Example", -700, "CNY")]);
    await ingest({ store }, [eb("BALANCE-2", "BALANCE-2 Converted 100.00 EUR to 700.00 CNY (fee: 0.50 EUR)", -99.5)]);
    expect((await store.rows.list({ from: "2026-12-01", to: "2026-12-31" })).find((t) => t.origCurrency === "CNY")).toMatchObject({ amountHome: -99.5 });
  });

  it("the statement CSVs are valued the same way, the conversion fee apart", async () => {
    const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");
    const store = await newStore("Matti Meikalainen"); // the name in the statement fixtures
    await ingest({ store }, [...parseWise(load("wise-cny.csv")), ...parseWise(load("wise-eur.csv"))]);
    const day = (await store.rows.list({ from: "2026-11-01", to: "2026-11-30" })).filter((t) => t.date === "2026-11-22");
    expect(day.find((t) => t.origCurrency === "CNY")).toMatchObject({ amountHome: -497.66, kind: "Spend" });
    expect(sum(day.filter((t) => t.kind === "Spend"))).toBe(-500);
  });
});

describe("first in, first out", () => {
  const fact = (id: string, date: string, text: string, amount: number, currency = "CNY", extra: Record<string, unknown> = {}): Fact => ({
    id, type: "bank", source: "import", externalId: id, account: "Wise", date, amount: currency === "EUR" ? amount : null, currency: "EUR", created: "",
    data: { bankText: text, origAmount: amount, origCurrency: currency, ...extra },
  });
  const value = (facts: Fact[]) => foreignValues(facts, (f) => f.amount);

  it("spends the oldest CNY first, and a lot spent in full adds up to what it cost", () => {
    const v = value([
      fact("c1", "2026-10-01", "Converted 100.00 EUR to 700.00 CNY", -100, "EUR"),
      fact("c2", "2026-11-01", "Converted 100.00 EUR to 800.00 CNY", -100, "EUR"),
      fact("a", "2026-10-02", "Shop", -300),
      fact("b", "2026-11-02", "Shop", -600), // 400 from the first lot, 200 from the second
      fact("c", "2026-11-03", "Shop", -600), // the rest of the second lot
    ]);
    expect([v.get("a"), v.get("b"), v.get("c")]).toEqual([-42.86, -82.14, -75]);
    expect(-(v.get("a")! + v.get("b")! + v.get("c")!)).toBeCloseTo(200, 6);
  });

  it("counts the conversion fee apart (a statement row of its own) and never values more CNY than was bought", () => {
    const v = value([
      fact("c1", "2026-10-01", "Converted 500.00 EUR to 3,500.00 CNY", -500, "EUR", { fee: 2.5 }),
      fact("a", "2026-10-01", "Sent money", -3500),
      fact("b", "2026-10-05", "Shop", -10),
      fact("in", "2026-10-06", "Money from a friend", 50),
      fact("d", "2026-10-07", "Shop", -20),
    ]);
    expect(v.get("a")).toBe(-497.5);
    expect(v.get("b")).toBeNull(); // no CNY bought for it
    expect(v.get("in")).toBeNull(); // not bought with euros: tally doesn't know what it is worth
    expect(v.get("d")).toBeNull();
  });
});
