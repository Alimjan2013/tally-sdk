import { describe, expect, it } from "vitest";
import { parseRevolut } from "../src/core/parsers/revolut";
import { classify, classifyAll } from "./helpers/classify";
import { knowFor } from "./helpers/know";
import { matchTransfers, type MatchRow } from "../src/core/match";
import { summarizeGroup, validateGroup, type Group } from "../src/core/groups";
import { validatePatch } from "../src/core/ledger";
import type { Txn } from "../src/core/report";

const household = { self: /meikalainen|matti/i, partner: /virtanen|liisa/i };
const profile = knowFor(household);
const HEAD = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\n";

describe("Revolut edge rows", () => {
  it("counts a card payment from a savings pocket as spending", () => {
    const [r] = parseRevolut(HEAD + "Card Payment,Savings,2026-10-01 10:00:00,2026-10-01 10:00:01,Spotify,-10.99,0.00,EUR,COMPLETED,5.00\n").map((x) =>
      classify(x, profile),
    );
    expect(r.kind).toBe("Spend");
  });

  it("turns a plan fee (amount 0, fee only) into a cost", () => {
    const csv = HEAD + "Fee,Current,2026-10-02 10:00:00,2026-10-02 10:00:01,Premium plan fee,0.00,10.99,EUR,COMPLETED,5.00\n";
    const [r] = parseRevolut(csv);
    expect(r.amount).toBe(-10.99);
    expect(r.fee ?? 0).toBe(0);
    // Same id as before the fix, so re-imports don't duplicate the row.
    expect(r.importId).toContain("0.00");
  });
});

const row = (id: string, account: MatchRow["account"], date: string, amountHome: number, extra: Partial<MatchRow> = {}): MatchRow => ({
  id,
  account,
  date,
  amountHome,
  kind: "Move",
  name: id,
  ...extra,
});

describe("joint settlements (case b)", () => {
  it("marks the personal side of a settlement as a payback", () => {
    const r = matchTransfers([
      row("joint-out", "Revolut Joint", "2026-11-03", -86.4, { kind: "Spend", settlement: true }),
      row("rev-in", "Revolut", "2026-11-03", 86.4),
      row("sp-out", "S-Pankki", "2026-11-10", -500),
      row("rev-in2", "Revolut", "2026-11-10", 500),
    ]);
    expect(r.paybacks).toEqual(["rev-in"]);
    expect(r.pairs).toEqual(expect.arrayContaining([["joint-out", "rev-in"], ["sp-out", "rev-in2"]]));
  });
});

const t = (p: Partial<Txn>): Txn => ({
  id: Math.random().toString(36),
  date: "2026-11-05",
  name: "x",
  account: "Revolut",
  amountHome: -10,
  kind: "Spend",
  category: null,
  share: 1,
  needsReview: false,
  notes: "",
  matched: false,
  ...p,
});

describe("groups (case c)", () => {
  const g: Group = { id: "g1", name: "Gift", date: "2026-11-01", notes: "" };
  const rows = [
    t({ amountHome: -1600, date: "2026-11-02" }),
    t({ amountHome: -400, date: "2026-11-01", account: "Revolut Joint", share: 0.5 }),
    t({ kind: "Spend", amountHome: 500 }),
  ];

  it("works out what was paid, what came back and the net cost", () => {
    const s = summarizeGroup(g, rows);
    expect(s).toMatchObject({ paid: 1800, paidBack: 500, netCost: 1300 });
    expect(s.rows.map((r) => r.date)).toEqual(["2026-11-01", "2026-11-02", "2026-11-05"]);
  });

  it("holds no part or owed amount: what people owe you is the debts ledger", () => {
    const s = summarizeGroup(g, rows) as unknown as Record<string, unknown>;
    expect(s).not.toHaveProperty("owedToYou");
    expect(s).not.toHaveProperty("myPart");
  });

  it("validates input", () => {
    expect(validateGroup({}, true)).toMatch(/name/);
    expect(validateGroup({ date: "1.2.2026" }, false)).toMatch(/date/);
    const ok = validateGroup({ name: " Gift ", type: "Gift", myPart: 170, date: null }, true);
    expect(ok).toEqual({ name: "Gift", date: null });
  });

  it("links and unlinks a transaction", () => {
    expect(validatePatch({ group: "4275-abc" })).toEqual({ group: "4275-abc" });
    expect(validatePatch({ group: null })).toEqual({ group: null });
    expect(validatePatch({ group: "x y" })).toBeTypeOf("string");
  });
});

describe("family member's pocket", () => {
  const familyProfile = knowFor({ ...household, familyPocket: "Savings" });
  const csv =
    HEAD +
    "Card Payment,Savings,2026-11-22 09:12:44,2026-11-22 15:00:43,Claude,-22.59,0.00,EUR,COMPLETED,10.00\n" +
    "Transfer,Savings,2026-09-03 10:47:35,2026-09-03 10:47:35,From Flexible Cash Funds,128.00,0.00,EUR,COMPLETED,138.00\n" +
    "Transfer,Current,2026-09-03 10:00:00,2026-09-03 10:00:01,From EUR Flexible Cash Funds,20.00,0.00,EUR,COMPLETED,20.00\n";
  const [card, topUp, mine] = parseRevolut(csv).map((x) => classify(x, familyProfile));

  it("leaves their card spending out of yours", () => {
    expect(card).toMatchObject({ kind: "Spend", category: "Family abroad", share: 0, amountHome: -22.59 });
  });

  it("counts money moved into the pocket as money sent to family", () => {
    expect(topUp).toMatchObject({ kind: "Spend", category: "Family abroad", share: 1, amount: -128, amountHome: -128 });
    expect(topUp.importId).toContain("128.00");
  });

  it("doesn't import their card spending at all, only what you put in", () => {
    const rows = classifyAll(parseRevolut(csv), familyProfile);
    expect(rows.map((r) => r.name)).toEqual(["From Flexible Cash Funds", "From EUR Flexible Cash Funds"]);
    expect(classifyAll(parseRevolut(csv), profile)).toHaveLength(3);
  });

  it("leaves your own pockets alone", () => {
    expect(mine).toMatchObject({ kind: "Move", to: "Revolut Savings" });
    const [r] = parseRevolut(csv).map((x) => classify(x, profile));
    expect(r.kind).toBe("Spend");
    expect(r.share).toBe(1);
  });
});
