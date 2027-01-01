/** Loans with set payments: how far each is, and what to put by. All names and amounts are made up. */
import { describe, expect, it, vi } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { loanProgress, validateLoans, type Loan } from "../src/core/loans";
import { testApp } from "./helpers/app";

const van = (x: Partial<Loan> = {}): Loan => ({ name: "Van", payments: [{ month: "2027-03", amount: 100 }, { month: "2027-07", amount: 600 }, { month: "2028-01", amount: 300 }], repaid: 0, savedIn: [], ...x });
const at = (loans: Loan[], has: Record<string, number | null>, today = "2027-01-10") => loanProgress(loans, Object.entries(has).map(([account, mineHome]) => ({ account, mineHome })), today);

describe("how far a loan is", () => {
  it("fills the earliest payment first, with what is repaid and then what is put by", () => {
    const [l] = at([van({ repaid: 150, savedIn: [{ account: "Pot", upTo: null }] })], { Pot: 200 });
    expect(l).toMatchObject({ total: 1000, repaid: 150, saved: 200, open: 650 });
    expect(l!.payments.map((p) => [p.repaid, p.saved])).toEqual([[100, 0], [50, 200], [0, 0]]);
    // 350 more by July is 6 months of 58.34; 650 by January 2028 is 12 of 54.17.
    expect(l!.monthly).toBe(58.34);
  });

  it("the payment that is hardest to have ready sets the month, also a late one", () => {
    expect(at([van()], {})[0]!.monthly).toBe(116.67);
    expect(at([van()], {}, "2027-08-01")[0]!.monthly).toBe(700);
  });

  it("takes only the part of an account that is for it, and shows when the account fell below", () => {
    const savedIn = [{ account: "Pot", upTo: 300 }, { account: "Gone", upTo: null }];
    expect(at([van({ savedIn })], { Pot: 900, Gone: null })[0]).toMatchObject({ saved: 300, savedIn: [{ has: 300 }, { has: null }] });
    expect(at([van({ savedIn })], { Pot: 120.5 })[0]).toMatchObject({ saved: 120.5, savedIn: [{ upTo: 300, has: 120.5 }, { has: null }] });
    expect(at([van({ savedIn })], { Pot: -40 })[0]!.saved).toBe(0);
  });

  it("counts money once over several loans, and never more than is left to pay", () => {
    const savedIn = [{ account: "Pot", upTo: null }];
    const [a, b] = at([van({ repaid: 900, savedIn }), van({ name: "Boat", savedIn })], { Pot: 250 });
    expect([a!.saved, a!.open, a!.monthly, b!.saved]).toEqual([100, 0, 0, 150]);
  });
});

it("refuses what can't be a plan", () => {
  for (const [bad, why] of [
    [{}, /list/],
    [[van({ name: " " })], /name/],
    [[van(), van()], /already/],
    [[van({ payments: [] })], /payments/],
    [[van({ payments: [{ month: "2027-13", amount: 5 }] })], /month/],
    [[van({ repaid: 1000.01 })], /repaid/],
    [[van({ savedIn: [{ account: "Pot", upTo: null }, { account: "Pot", upTo: 5 }] })], /once/],
  ] as const) expect(validateLoans(bad)).toMatch(why);
});

it("is a plan only: what you are worth stays, and it follows the account", async () => {
  const noRates = (async () => new Response("", { status: 500 })) as typeof fetch;
  const tally = createTally({ store: memoryStore(), today: () => "2027-01-10", fetch: noRates });
  await tally.tell({ accounts: [{ name: "Pot" }] });
  await tally.balances.addSnapshot({ account: "Pot", balance: 400, date: "2027-01-01" });
  await tally.balances.saveLoans([van({ savedIn: [{ account: "Pot", upTo: null }] })]);
  const now = async () => (await tally.balances.summary()).summary;
  expect([(await now()).netWorthHome, (await now()).loans[0]!.saved]).toEqual([400, 400]);
  await tally.balances.addSnapshot({ account: "Pot", balance: 250, date: "2027-01-09" });
  expect((await now()).loans[0]!.saved).toBe(250);
  await expect(tally.balances.saveLoans([van({ savedIn: [{ account: "Nowhere", upTo: null }] })])).rejects.toThrow("no account of yours");
  await tally.balances.saveLoans([]);
  expect((await now()).loans).toEqual([]);
});

it("is saved and read over the API, by its own ledger only", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ rates: {}, date: "2027-01-10" }));
  const app = await testApp();
  const call = (who: string, method: string, path: string, body?: object) =>
    app.request(`/api${path}`, { method, headers: { cookie: `session=${who}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
  expect((await call("ann", "PUT", "/loans", { loans: [van({ repaid: 100 })] })).status).toBe(200);
  const read = async (who: string) => ((await (await call(who, "GET", "/balances")).json()) as any).loans;
  expect(await read("ann")).toMatchObject([{ name: "Van", total: 1000, repaid: 100, open: 900 }]);
  expect(await read("bob")).toEqual([]);
  expect((await call("ann", "PUT", "/loans", { loans: "all" })).status).toBe(400);
  vi.unstubAllGlobals();
});
