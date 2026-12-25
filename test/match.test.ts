import { describe, expect, it } from "vitest";
import { matchTransfers, type MatchRow } from "../src/core/match";
import { knowFor } from "./helpers/know";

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
