/** What you owe your banks: a balance that what you buy with a card raises and what you pay back lowers. All names and amounts are made up. */
import { describe, expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { REPAYMENT } from "../src/core/parsers/wallets";
import { checkBalances } from "../src/core/alerts";
import { worthSeries } from "../src/core/networth";

const noRates = (async () => new Response("", { status: 500 })) as typeof fetch;
type Extra = { type?: string; notes?: string };

async function start(today = "2026-12-31") {
  const tally = createTally({ store: memoryStore(), today: () => today, fetch: noRates });
  await tally.tell({
    accounts: [{ name: "Wallet" }],
    rules: [
      { id: "me", when: { mentionsAny: ["me"] }, then: { kind: "Move", to: "@account" } },
      { id: "card", when: { bankType: [REPAYMENT] }, then: { kind: "Move", to: "@account" } },
      { id: "loan", when: { bankType: ["信用卡E招贷"] }, then: { kind: "Move", to: "@account" } },
      { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Food" } },
    ],
  });
  await tally.people.create({ name: "Robin Example", relation: "me", aliases: ["Robin Example"] });
  let n = 0;
  const add = async (date: string, name: string, amount: number, x: Extra = {}) => {
    const r = await tally.import([{ importId: `t${n++}`, account: "Wallet", date, name, amount, currency: "EUR", fee: 0, bankType: x.type ?? "", notes: x.notes ?? "" }]);
    await tally.run();
    return r.ids[0]!;
  };
  const buy = (date: string, amount: number, card: string) => add(date, "Noodles", -amount, { notes: `支付宝 · ${card}` });
  const self = (date: string, amount: number) => add(date, "Robin Example", -amount, { type: "银联无卡自助消费", notes: "银联无卡自助消费 · 招商银行储蓄卡(0000)" });
  const summary = async () => (await tally.balances.summary()).summary;
  const balance = async (name: string) => (await summary()).accounts.find((a) => a.account === name)?.balance;
  const spent = async (month: string) => (await tally.report(month))?.spending ?? 0;
  return { tally, add, buy, self, summary, balance, spent };
}

describe("what you owe a bank", () => {
  it("goes up with what the card bought and down with what you paid back, and only what was bought is spent", async () => {
    const { tally, add, buy, balance, spent, summary } = await start();
    await buy("2026-10-02", 70, "浦发银行信用卡(0000)");
    await tally.balances.owe({ bank: "浦发银行", owed: 3000, date: "2026-10-31" });
    await tally.balances.addSnapshot({ account: "Wallet", balance: 2000, date: "2026-10-31" });
    await buy("2026-11-02", 500, "浦发银行信用卡(0000)");
    await add("2026-11-20", "浦发银行信用卡还款", -800, { type: REPAYMENT });
    expect([await balance("浦发银行"), await balance("Wallet"), await spent("2026-11")]).toEqual([-2700, 1200, 500]);
    // Only what was bought made you poorer.
    expect((await summary()).netWorthHome).toBe(-1000 - 500);
    expect((await tally.places.list()).questions).toEqual([]);
  });

  it("is unknown, not zero, until you say it", async () => {
    const { tally, buy, summary } = await start();
    await buy("2026-11-02", 50, "江苏银行信用卡(0000)");
    expect((await summary()).unknown).toEqual([{ name: "江苏银行", currency: "EUR", owed: true }]);
    expect((await summary()).missing).toEqual(["江苏银行"]);
    const { snapshot } = await tally.balances.owe({ bank: "江苏银行", owed: 0 });
    expect([(await summary()).unknown, (await summary()).missing, snapshot.balance]).toEqual([[], [], 0]);
    await tally.balances.archiveSnapshot(snapshot.id, true);
    expect((await summary()).missing).toEqual(["江苏银行"]);
  });

  it("holds a bank's card and its cash loan as one, so a loan changes nothing you are worth or spend", async () => {
    const { tally, add, balance, spent, summary } = await start();
    await tally.balances.owe({ bank: "招商银行", owed: 100, date: "2026-10-31" });
    await tally.balances.addSnapshot({ account: "Wallet", balance: 0, date: "2026-10-31" });
    await add("2026-11-05", "Robin Example", 1200, { type: "信用卡E招贷", notes: "信用卡E招贷 · 招商银行储蓄卡(0000)" });
    expect([await balance("招商银行"), await balance("Wallet"), (await summary()).netWorthHome]).toEqual([-1300, 1200, -100]);
    await add("2026-12-05", "Robin Example", -150, { type: REPAYMENT, notes: "信用卡还款 · 招商银行储蓄卡(0000)" });
    await add("2026-12-18", "信用卡利息和手续费", -9, { type: "信用卡利息和手续费", notes: "招商银行 2026-12" });
    expect([await balance("招商银行"), await balance("Wallet"), (await summary()).netWorthHome]).toEqual([-1159, 1050, -109]);
    expect([await spent("2026-11"), await spent("2026-12")]).toEqual([0, 9]);
  });

  it("a refund to the card lowers it; 花呗 and the banks' credit inside it are one", async () => {
    const { tally, add, buy, balance } = await start();
    await tally.balances.owe({ bank: "花呗", owed: 0, date: "2026-10-31" });
    await buy("2026-11-02", 40, "花呗分期(3期)");
    await buy("2026-11-03", 10, "江苏银行信用购");
    const back = await add("2026-11-04", "Noodles", 15, { notes: "支付宝 · 花呗", type: "退款" });
    await tally.rows.update(back, { kind: "Spend", category: "Food" });
    await add("2026-11-10", "花呗", -20, { type: REPAYMENT, notes: "花呗主动还款 · 支付宝 · 招商银行储蓄卡(0000)" });
    expect(await balance("花呗")).toBe(-15);
  });

  it("books what you owe beyond what tally expected as spent, once, when you say so", async () => {
    const { tally, balance, spent } = await start();
    await tally.balances.owe({ bank: "浦发银行", owed: 300, date: "2026-11-30" });
    const same = await tally.balances.owe({ bank: "浦发银行", owed: 250, date: "2026-12-10", missed: { name: "Interest", category: "Fees" } });
    expect([same.missed, await spent("2026-12")]).toEqual([null, 0]);
    const more = await tally.balances.owe({ bank: "浦发银行", owed: 262.5, date: "2026-12-20", missed: { name: "Interest", category: "Fees" } });
    expect(more.missed).toEqual(expect.any(String));
    expect([await balance("浦发银行"), await spent("2026-12"), (await tally.rows.get(more.missed!))?.category]).toEqual([-262.5, 12.5, "Fees"]);
  });

  it("isn't asked about when it is old, and can't be a name of an account of yours", async () => {
    const { tally } = await start();
    await tally.balances.owe({ bank: "浦发银行", owed: 300, date: "2026-01-31" });
    const { snaps, rows, summary } = await tally.balances.summary();
    expect(checkBalances(snaps, rows, "2026-12-31", await tally.accounts.list(), summary.rates)).toEqual([]);
    await expect(tally.balances.owe({ bank: "Wallet", owed: 1 })).rejects.toThrow("account of yours");
  });
});

describe("a repayment that doesn't say which bank", () => {
  it("is an ordinary transfer until you follow a bank it could be", async () => {
    const { self, summary } = await start();
    await self("2026-11-05", 80);
    expect([(await summary()).unknown, (await summary()).unnamed]).toEqual([[], []]);
  });

  it("goes to the bank something for that amount was bought with, or the one you owe most, never to one that names itself", async () => {
    const { tally, add, buy, self, balance, summary } = await start();
    for (const [bank, owed] of [["浦发银行", 900], ["建设银行", 100], ["江苏银行", 5000]] as const) await tally.balances.owe({ bank, owed, date: "2026-10-31" });
    await tally.balances.addSnapshot({ account: "Wallet", balance: 1000, date: "2026-10-31" });
    await add("2026-11-01", "江苏银行互联还款", -10, { type: REPAYMENT });
    await buy("2026-11-02", 28, "建设银行信用卡(0000)");
    await self("2026-11-15", 28);
    const id = await self("2026-11-20", 300);
    expect([await balance("浦发银行"), await balance("建设银行"), await balance("江苏银行"), await balance("Wallet")]).toEqual([-600, -100, -4990, 662]);
    expect((await summary()).unnamed.map((x) => [x.amount, x.to, x.said])).toEqual([[-300, "浦发银行", false], [-28, "建设银行", false]]);
    const worth = (await summary()).netWorthHome;
    const { batch } = await tally.balances.paidTo([id], "建设银行");
    expect([await balance("浦发银行"), await balance("建设银行"), (await summary()).netWorthHome]).toEqual([-900, 200, worth]);
    expect((await summary()).unnamed[0]).toMatchObject({ id, to: "建设银行", said: true });
    await tally.places.undo(batch);
    expect(await balance("浦发银行")).toBe(-600);
    await tally.balances.paidTo([id], null);
    expect([await balance("浦发银行"), (await summary()).netWorthHome]).toEqual([-900, worth - 300]);
  });
});

it("net worth before the first number is worked back: only what was spent lowered it", async () => {
  const { tally, add, buy } = await start();
  await buy("2026-11-02", 500, "浦发银行信用卡(0000)");
  await add("2026-11-20", "浦发银行信用卡还款", -800, { type: REPAYMENT });
  await tally.balances.owe({ bank: "浦发银行", owed: 2700 });
  await tally.balances.addSnapshot({ account: "Wallet", balance: 1200 });
  const { snaps, rows } = await tally.balances.history("2026-10-31");
  const points = worthSeries(snaps, rows, { EUR: 1 }, "2026-10-31", "2026-12-31", await tally.accounts.list());
  expect([points[0]!.total, points.at(-1)!.total]).toEqual([-1000, -1500]);
});

describe("an account that files feed", () => {
  const fed = async () => {
    const x = await start();
    await x.tally.accounts.open("Pot", "EUR");
    await x.tally.accounts.save({ name: "Pot", countsFrom: "2026-01-01" } as never);
    await x.tally.balances.addSnapshot({ account: "Pot", balance: 0, date: "2026-10-31" });
    await x.tally.balances.addSnapshot({ account: "Wallet", balance: 1000, date: "2026-10-31" });
    let n = 0;
    const put = async (account: string, date: string, name: string, amount: number, notes = "") => {
      await x.tally.import([{ importId: `p${n++}`, account, date, name, amount, currency: "EUR", fee: 0, bankType: "", notes }]);
      await x.tally.run();
    };
    return { ...x, put };
  };

  it("grows by what you sent there from elsewhere, and not by what moves inside it", async () => {
    const { put, balance, summary } = await fed();
    await put("Wallet", "2026-11-01", "Robin Example", -500);
    await put("Pot", "2026-11-02", "Robin Example", 497);
    await put("Pot", "2026-11-03", "Robin Example", 80);
    await put("Pot", "2026-11-20", "Robin Example", 60, "跨境收款");
    expect([await balance("Pot"), await balance("Wallet"), (await summary()).netWorthHome]).toEqual([557, 500, 1057]);
  });

  it("sent before its check and arrived after it is still there", async () => {
    const x = await fed();
    const { put, balance } = x;
    await put("Wallet", "2026-10-30", "Robin Example", -200);
    await put("Pot", "2026-11-01", "Robin Example", 200);
    expect(await balance("Pot")).toBe(200);
    // Files leave gaps: an old number or one below zero is no alarm.
    const { snaps, rows, summary } = await x.tally.balances.summary();
    expect(checkBalances(snaps, rows, "2027-06-01", await x.tally.accounts.list(), summary.rates).filter((a) => a.subject === "Pot")).toEqual([]);
  });
});
