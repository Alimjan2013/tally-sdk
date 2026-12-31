import { describe, expect, it } from "vitest";
import { matchTransfers, type MatchRow } from "../src/core/match";
import { knowFor } from "./helpers/know";
import { createTally, memoryStore } from "../src/index";
import { thingInsert } from "../src/core/view";
import { csv } from "../src/sources/public";

const row = (id: string, account: MatchRow["account"], date: string, amountHome: number, kind: MatchRow["kind"] = "Move"): MatchRow => ({
  id,
  account,
  date,
  amountHome,
  kind,
  name: id,
});

describe("matchTransfers", () => {
  it("pairs the same amount across accounts within a few days", () => {
    const r = matchTransfers([
      row("business-out", "Business", "2026-11-12", -1250),
      row("everyday-in", "Everyday", "2026-11-12", 1250),
      row("everyday-out", "Everyday", "2026-11-05", -500),
      row("travel-in", "Travel Money", "2026-11-06", 500),
    ]);
    expect(r.pairs).toEqual(
      expect.arrayContaining([
        ["business-out", "everyday-in"],
        ["everyday-out", "travel-in"],
      ]),
    );
    expect(r.unmatched).toEqual([]);
  });

  it("prefers the closest date when amounts repeat", () => {
    const r = matchTransfers([
      row("out-19", "Business", "2026-09-19", -550),
      row("out-23", "Business", "2026-09-23", -550),
      row("in-19", "Everyday", "2026-09-19", 550),
      row("in-23", "Everyday", "2026-09-23", 550),
    ]);
    expect(r.pairs).toEqual(
      expect.arrayContaining([
        ["out-19", "in-19"],
        ["out-23", "in-23"],
      ]),
    );
  });

  it("does not pair within one account, across too many days, or non-transfers", () => {
    const r = matchTransfers([
      row("a", "Everyday", "2026-08-01", -50),
      row("b", "Everyday", "2026-08-01", 50),
      row("c", "Travel Money", "2026-08-19", 50),
      row("d", "Business", "2026-08-01", -50, "Spend"),
    ]);
    expect(r.pairs).toEqual([]);
    expect(r.unmatched.sort()).toEqual(["a", "b", "c"]);
  });

  it("never flags money arriving in the joint account (partner's contributions)", () => {
    const r = matchTransfers([row("partner-topup", "Our Home", "2026-08-10", 700)], knowFor());
    expect(r.unmatched).toEqual([]);
  });

  it("links a joint settlement to the inflow on your own account", () => {
    const r = matchTransfers([
      { ...row("joint-settle", "Our Home", "2026-08-19", -14.2, "Spend"), settlement: true },
      row("everyday-in", "Everyday", "2026-08-19", 14.2),
      { ...row("joint-to-partner", "Our Home", "2026-08-01", -72.5, "Spend"), settlement: true },
    ]);
    expect(r.pairs).toEqual([["joint-settle", "everyday-in"]]);
    expect(r.paybacks).toEqual(["everyday-in"]);
    expect(r.unmatched).toEqual([]);
  });

  it("sends unmatched own transfers to savings: a broker's deposit -> Index Funds, to yourself -> Fixed Term", () => {
    const r = matchTransfers([
      row("top-up", "Business", "2026-10-13", -550),
      row("everyday-in", "Everyday", "2026-10-13", 550),
      { ...row("to-broker", "Business", "2026-10-13", -150), name: "Broker deposit" },
      { ...row("to-self", "Everyday", "2026-10-13", -420), toSelf: true },
      { ...row("from-self", "Everyday", "2026-09-01", 1), toSelf: true },
    ], knowFor());
    expect(r.pairs).toEqual([["top-up", "everyday-in"]]);
    expect(r.savings).toEqual([
      { id: "to-broker", to: "Index Funds" },
      { id: "to-self", to: "Fixed Term" },
    ]);
    expect(r.unmatched).toEqual(["from-self"]);
  });
});

describe("a transfer whose other side is not in yet", () => {
  const cols = (account: string) => ({ account, date: "Date", amount: "Amount", text: "Text" });
  const lines = (account: string, ...l: string[]) => csv(`Date,Text,Amount\n${l.join("\n")}\n`, cols(account));
  const setup = async () => {
    let today = "2026-11-10";
    const store = memoryStore();
    const tally = createTally({ store, today: () => today });
    await tally.tell({
      accounts: [{ name: "Salary bank" }, { name: "Card bank" }, { name: "Fixed Term", kind: "savings", ledger: false }],
      rules: [{ id: "own", when: { name: "own account" }, then: { kind: "Move" } }, { id: "spend", when: {}, then: { kind: "Spend", category: "Other" } }],
    });
    await store.apply([thingInsert({ type: "rule", key: "self", name: "self", data: { list: "unpaired", order: 0, when: { name: "own account" }, then: { kind: "Move", to: "Fixed Term" } } })]);
    await tally.import(lines("Salary bank", "2026-11-10,Own account,-300"));
    const run = async (day: string) => {
      today = day;
      await tally.run();
      return (await tally.rows.list()).find((r) => r.account === "Salary bank")!;
    };
    return { tally, run };
  };

  it("waits for it, and pairs when it comes", async () => {
    const { tally, run } = await setup();
    expect(await run("2026-11-10")).toMatchObject({ kind: "Move", to: null, needsReview: false, matched: false, notes: "" });
    expect(await run("2026-11-14")).toMatchObject({ to: null, needsReview: false });
    await tally.import(lines("Card bank", "2026-11-13,Own account,300"));
    expect(await run("2026-11-14")).toMatchObject({ to: null, matched: true });
    expect(await run("2026-11-20")).toMatchObject({ to: null, matched: true });
  });

  it("asks once where an unknown account number leads, and files the next one there at once", async () => {
    const { tally, run } = await setup();
    const to = (id: string, date: string, otherAccount: string) => tally.import([{ importId: id, account: "Salary bank", date, name: "Own account", amount: -50, currency: "EUR", fee: 0, bankType: "OUT", otherAccount }]);
    const row = async (date: string) => (await tally.rows.list()).find((r) => r.date === date)!;
    await to("a", "2026-11-11", "…1234");
    await run("2026-11-12");
    expect(await row("2026-11-11")).toMatchObject({ to: null, needsReview: false });
    await run("2026-11-16");
    expect(await row("2026-11-11")).toMatchObject({ to: null, needsReview: true, otherAccount: "…1234" });
    await tally.rows.update((await row("2026-11-11")).id, { kind: "Move", to: "Fixed Term", needsReview: false });
    await to("b", "2026-11-17", "…1234");
    await to("c", "2026-11-18", "Card bank");
    await run("2026-11-18");
    expect(await row("2026-11-17")).toMatchObject({ to: "Fixed Term", needsReview: false });
    // Money back from there is known too.
    await tally.import([{ importId: "d", account: "Salary bank", date: "2026-11-19", name: "Own account", amount: 20, currency: "EUR", fee: 0, bankType: "IN", otherAccount: "…1234" }]);
    await run("2026-11-19");
    expect(await row("2026-11-19")).toMatchObject({ to: "Fixed Term", needsReview: false });
    // An account tally reads never turns into savings, however late its own line is.
    await run("2026-11-30");
    expect(await row("2026-11-18")).toMatchObject({ to: null, needsReview: false });
  });

  it("takes an account number whose transfers paired before as your own account", async () => {
    const { tally, run } = await setup();
    const line = (id: string, account: string, date: string, amount: number, otherAccount?: string) => ({ importId: id, account, date, name: "Own account", amount, currency: "EUR", fee: 0, bankType: "", otherAccount });
    await tally.import([line("a", "Salary bank", "2026-11-11", -70, "…9999"), line("b", "Card bank", "2026-11-12", 70)]);
    await run("2026-11-12");
    await tally.import([line("c", "Salary bank", "2026-11-13", -80, "…9999")]);
    await run("2026-11-25");
    expect((await tally.rows.list()).find((r) => r.date === "2026-11-13")).toMatchObject({ to: null, needsReview: false });
  });

  it("files it to savings once it is late", async () => {
    const { run } = await setup();
    await run("2026-11-10");
    expect(await run("2026-11-15")).toMatchObject({ to: "Fixed Term", matched: false });
  });

  it("leaves it alone when you said it only moved", async () => {
    const { tally, run } = await setup();
    const row = await run("2026-11-15");
    await tally.rows.update(row.id, { kind: "Move", to: null });
    expect(await run("2026-11-16")).toMatchObject({ to: null, needsReview: false });
  });
});
