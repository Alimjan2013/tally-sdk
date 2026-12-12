import { describe, expect, it } from "vitest";
import { matchTransfers, type MatchRow } from "../src/core/match";

const row = (id: string, account: MatchRow["account"], date: string, amountEur: number, kind: MatchRow["kind"] = "Move"): MatchRow => ({
  id,
  account,
  date,
  amountEur,
  kind,
  name: id,
});

describe("matchTransfers", () => {
  it("pairs the same amount across accounts within a few days", () => {
    const r = matchTransfers([
      row("spankki-out", "S-Pankki", "2026-11-14", -1400),
      row("revolut-in", "Revolut", "2026-11-14", 1400),
      row("revolut-out", "Revolut", "2026-11-05", -500),
      row("wise-in", "Wise", "2026-11-06", 500),
    ]);
    expect(r.pairs).toEqual(
      expect.arrayContaining([
        ["spankki-out", "revolut-in"],
        ["revolut-out", "wise-in"],
      ]),
    );
    expect(r.unmatched).toEqual([]);
  });

  it("prefers the closest date when amounts repeat", () => {
    const r = matchTransfers([
      row("out-19", "S-Pankki", "2026-09-19", -600),
      row("out-23", "S-Pankki", "2026-09-23", -600),
      row("in-19", "Revolut", "2026-09-19", 600),
      row("in-23", "Revolut", "2026-09-23", 600),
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
      row("a", "Revolut", "2026-08-01", -50),
      row("b", "Revolut", "2026-08-01", 50),
      row("c", "Wise", "2026-08-20", 50),
      row("d", "S-Pankki", "2026-08-01", -50, "Spend"),
    ]);
    expect(r.pairs).toEqual([]);
    expect(r.unmatched.sort()).toEqual(["a", "b", "c"]);
  });

  it("never flags money arriving in the joint account (partner's contributions)", () => {
    const r = matchTransfers([row("partner-topup", "Revolut Joint", "2026-08-10", 850)], knowFor());
    expect(r.unmatched).toEqual([]);
  });

  it("links a joint settlement to the inflow on your own account", () => {
    const r = matchTransfers([
      { ...row("joint-settle", "Revolut Joint", "2026-08-20", -16.6, "Spend"), settlement: true },
      row("revolut-in", "Revolut", "2026-08-20", 16.6),
      { ...row("joint-to-partner", "Revolut Joint", "2026-08-01", -95.8, "Spend"), settlement: true },
    ]);
    expect(r.pairs).toEqual([["joint-settle", "revolut-in"]]);
    expect(r.unmatched).toEqual([]);
  });

  it("sends unmatched own transfers to savings: Trustly -> Nordnet, to yourself -> Danske", () => {
    const r = matchTransfers([
      row("trustly-topup", "S-Pankki", "2026-10-15", -600),
      row("revolut-in", "Revolut", "2026-10-15", 600),
      { ...row("trustly-nordnet", "S-Pankki", "2026-10-15", -140), name: "Trustly Group AB" },
      { ...row("to-self", "Revolut", "2026-10-15", -565), toSelf: true },
      { ...row("from-self", "Revolut", "2026-09-01", 1), toSelf: true },
    ], knowFor());
    expect(r.pairs).toEqual([["trustly-topup", "revolut-in"]]);
    expect(r.savings).toEqual([
      { id: "trustly-nordnet", to: "Nordnet" },
      { id: "to-self", to: "Danske Savings" },
    ]);
    expect(r.unmatched).toEqual(["from-self"]);
  });
});

import { earlyTransferFixes } from "../src/core/match";
import { knowFor } from "./helpers/know";

describe("earlyTransferFixes", () => {
  const know = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i });
  const rows = [
    row("rent", "S-Pankki", "2026-05-15", -800, "Move"),
    row("back", "Revolut", "2026-05-21", 20, "Move"),
    row("aug", "Revolut", "2026-08-20", -100, "Move"),
    row("netflix", "Wise", "2026-06-01", -7.71, "Move"),
    row("self", "Wise", "2026-06-01", -50, "Move"),
  ];
  rows[0].name = "Matti Meikalainen & Liisa Virtanen (vuokra to joint account)";
  rows[1].name = "Transfer from MATTI MEIKALAINEN & LIISA VIRTANEN";
  rows[2].name = "Transfer to MATTI MEIKALAINEN & LIISA VIRTANEN";
  rows[3].name = "Wise: Matti Meikalainen -> Netflix | Cat: Bills";
  rows[4].name = "Wise: Matti Meikalainen -> Matti Meikalainen";

  it("turns joint transfers before the joint statement into spending and own money back, and Wise card lines into spending", () => {
    const f = earlyTransferFixes(rows, know, "2026-08-01");
    expect(f).toEqual([
      expect.objectContaining({ id: "rent", kind: "Spend", category: "Housing & Rent" }),
      expect.objectContaining({ id: "back", kind: "Move", category: "Internal Transfer" }),
      expect.objectContaining({ id: "netflix", kind: "Spend", category: "Subscriptions & Tech" }),
    ]);
  });
});
