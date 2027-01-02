import { describe, expect, it } from "vitest";
import { checkBalances, describe as words } from "../src/core/alerts";
import { home, importable, ME, type Account, type Line } from "./helpers/life";

const to = (account: Account, date: string, amount: number): Line => ({ account, date, name: `Transfer ${ME}`, amount });
const shop = (account: Account, date: string, amount: number): Line => ({ account, date, name: "Corner shop", amount });

/** Main and Spare give lines and balances; Vault, a savings account, only a balance. */
async function books(balances: [Account, string, number][]) {
  const h = await home("2026-12-10");
  await h.tally.tell({ accounts: (["Main", "Spare"] as const).map((name) => ({ name, source: "statement" as const, balance: true })) });
  await h.tally.tell({ accounts: [{ name: "Vault", kind: "savings", source: "deposits", balance: true }] });
  for (const [account, date, balance] of balances) await h.tally.balances.addSnapshot({ account, date, balance, source: "Statement" });
  const off = async (today: string) => {
    const { snaps, rows, summary } = await h.tally.balances.summary(today);
    const found = checkBalances(snaps, rows, today, await h.tally.accounts.list(), summary.rates).filter((f) => f.kind === "balance_gap");
    return { found, gaps: found.map((f) => [f.subject, f.detail.date, f.detail.gap]), summary };
  };
  return { ...h, off };
}

const SENT: [Account, string, number][] = [["Main", "2026-12-08", 1000], ["Main", "2026-12-10", 100], ["Spare", "2026-12-08", 50], ["Spare", "2026-12-10", 950]];

describe("a balance that only the other account explains", () => {
  it("counts what arrived in your other account before this bank gives its line", async () => {
    const h = await books(SENT);
    await h.sync(importable([to("Spare", "2026-12-10", 900)]));
    expect((await h.off("2026-12-12")).gaps).toEqual([]);
  });

  it("says what is left, and where the rest was seen", async () => {
    const h = await books([["Main", "2026-12-08", 1000], ["Main", "2026-12-10", 60], ["Spare", "2026-12-08", 50], ["Spare", "2026-12-10", 950]]);
    await h.sync(importable([to("Spare", "2026-12-10", 900)]));
    const { found, summary } = await h.off("2026-12-12");
    expect(found).toMatchObject([{ subject: "Main", detail: { expected: 100, reported: 60, gap: -40, known: [{ date: "2026-12-10", account: "Spare", amount: -900 }] } }]);
    expect(words(found[0]!)).toMatchObject({ title: "Main is off by −€40.00", text: expect.stringContaining("€900.00 to Spare on 10 Dec") });
    expect(summary.accounts.find((a) => a.account === "Main")!.last).toMatchObject({ expected: 100, gap: -40 });
  });

  it("doesn't count it again when the bank's own line comes, on a later day", async () => {
    const h = await books([["Main", "2026-12-08", 1000], ["Main", "2026-12-10", 60], ["Main", "2026-12-13", 60], ["Spare", "2026-12-08", 50], ["Spare", "2026-12-10", 950]]);
    await h.sync(importable([to("Spare", "2026-12-10", 900)]));
    await h.sync(importable([{ ...to("Main", "2026-12-13", -900), id: "late" }]), "2026-12-15");
    // The 40 nobody knows about stays, on its own day only.
    expect((await h.off("2026-12-15")).gaps).toEqual([["Main", "2026-12-10", -40]]);
    await h.sync(importable([{ ...shop("Main", "2026-12-13", -40), id: "shop" }]), "2026-12-15");
    expect((await h.off("2026-12-15")).gaps).toEqual([]);
  });

  it("counts a deposit in an account that gives no lines, before tally files where it went", async () => {
    const h = await books([["Main", "2026-12-08", 1000], ["Main", "2026-12-10", 500], ["Vault", "2026-12-08", 3000], ["Vault", "2026-12-10", 3510]]);
    await h.sync(importable([to("Main", "2026-12-10", -500)]));
    const { gaps, summary } = await h.off("2026-12-12");
    expect(gaps).toEqual([]);
    // Interest is no problem, and can still be read.
    expect(summary.accounts.find((a) => a.account === "Vault")!.last).toMatchObject({ expected: 3500, gap: 10 });
  });

  it("gives one transfer to one account, and none that is more than the gap", async () => {
    const h = await books([["Main", "2026-12-08", 1000], ["Main", "2026-12-10", 100], ["Vault", "2026-12-08", 3000], ["Vault", "2026-12-10", 2000], ["Spare", "2026-12-08", 50], ["Spare", "2026-12-10", 950]]);
    await h.sync(importable([to("Spare", "2026-12-10", 900)]));
    expect((await h.off("2026-12-12")).gaps).toEqual([["Vault", "2026-12-10", -1000]]);
    const less = await books([["Main", "2026-12-08", 1000], ["Main", "2026-12-10", 500], ["Spare", "2026-12-08", 50], ["Spare", "2026-12-10", 950]]);
    await less.sync(importable([to("Spare", "2026-12-10", 900)]));
    expect((await less.off("2026-12-12")).gaps).toEqual([["Main", "2026-12-10", -500]]);
  });

  it("takes only your own transfers", async () => {
    const h = await books(SENT);
    await h.sync(importable([shop("Spare", "2026-12-10", 900)]));
    expect((await h.off("2026-12-12")).gaps).toEqual([["Main", "2026-12-10", -900]]);
  });
});
