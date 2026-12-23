import { describe, expect, it } from "vitest";
import { fetchRates } from "../src/core/balances";
import { formatMoney, homeValue } from "../src/core/currency";
import { buildMonthlyReport } from "../src/core/monthly-report";
import type { Txn } from "../src/core/report";

describe("home currency helpers", () => {
  it("formats amounts in any currency", () => {
    expect(formatMoney(1234.5, "EUR")).toBe("€1,234.50");
    expect(formatMoney(-3.2, "USD")).toBe("−$3.20");
    expect(formatMoney(88, "CNY")).toBe("¥88.00");
    expect(formatMoney(1234.4, "EUR", 0)).toBe("€1,234");
  });

  it("takes a line's amount only when it is in the home currency", () => {
    expect(homeValue({ amount: -10, currency: "SEK" }, "SEK")).toBe(-10);
    expect(homeValue({ amount: -10, currency: "EUR" }, "SEK")).toBeNull();
    expect(homeValue({ amount: -10, currency: "" }, "SEK")).toBe(-10);
    expect(homeValue({ amount: -10, currency: "EUR", amountHome: -115 }, "SEK")).toBe(-115);
  });

  it("asks for rates from the home currency to the accounts' currencies, home itself at 1", async () => {
    const asked: string[] = [];
    const f = (async (u: string) => (asked.push(u), new Response(JSON.stringify({ date: "2026-12-18", rates: { EUR: 0.087, CNY: 0.66 } })))) as unknown as typeof fetch;
    const r = await fetchRates("SEK", [{ currency: "SEK" }, { currency: "EUR" }, { currency: "CNY" }, { currency: "EUR" }], f);
    expect(asked).toEqual(["https://api.frankfurter.dev/v1/latest?base=SEK&symbols=CNY,EUR"]);
    expect(r.rates).toEqual({ SEK: 1, EUR: 0.087, CNY: 0.66 });
    expect(await fetchRates("SEK", [{ currency: "SEK" }], f)).toEqual({ rates: { SEK: 1 }, date: null });
  });

  it("the monthly story names the home currency", () => {
    const row = { id: "a", date: "2026-11-05", name: "ICA", kind: "Spend", category: "Mat", amountHome: -1245.5, share: 1, account: "Kort", needsReview: false, notes: "" } as Txn;
    const r = buildMonthlyReport({ month: "2026-11", rows: [row], subscriptions: [], netWorth: null, today: "2026-12-02", know: { currency: "CNY" } });
    expect(r.story.join(" ")).toContain("You spent ¥1,246.");
  });
});

describe("large enough to mention", () => {
  it("is about the same worth in every home currency", async () => {
    const { about } = await import("../src/core/currency");
    expect([about(200, "EUR"), about(200, "GBP"), about(200, "JPY"), about(5, "SEK")]).toEqual([200, 200, 30_000, 50]);
    const { matchMoneyIn } = await import("../src/core/debts");
    const owes = { personId: "a", name: "Matti Korhonen", owes: 1000, entries: [{ id: "1", personId: "a", kind: "split", amount: 1000, date: "2026-11-01", txnId: null }] } as any;
    const paid = (home: string) => matchMoneyIn({ date: "2026-11-05", amountHome: 1500, name: "Matti Korhonen", bankName: null } as any, [{ id: "a", name: "Matti Korhonen", aliases: ["Matti Korhonen"] }], [owes], "", home);
    // 500 yen over is rounding up; 500 euros over is something else too.
    expect([paid("JPY"), paid("EUR")]).toMatchObject([{ confidence: 0.97 }, { confidence: 0.6 }]);
  });
});
