import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCsv } from "../src/core/csv";
import { parseRevolut } from "../src/core/parsers/revolut";
import { summarize } from "../src/core/rules";
import { classify } from "./helpers/classify";
import { knowFor } from "./helpers/know";
import { DEMO_ACCOUNTS } from "../src/core/demo";

// Someone whose joint account is the one Revolut names.
const accounts = DEMO_ACCOUNTS.map((a) => (a.joint ? { ...a, name: "Revolut Joint" } : a));
const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i }, accounts);
const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");

describe("parseCsv", () => {
  it("handles quoted commas and escaped quotes", () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\n')).toEqual([{ a: "x, y", b: 'say "hi"' }]);
  });
});

describe("personal Revolut", () => {
  const rows = parseRevolut(load("revolut-personal.csv")).map((r) => classify(r, profile));
  const byName = (n: string) => rows.find((r) => r.name === n)!;

  it("skips pending rows", () => {
    expect(rows).toHaveLength(9);
    expect(rows.some((r) => r.name === "Lidl")).toBe(false);
  });

  it("classifies each row", () => {
    expect(byName("Greengrocer")).toMatchObject({ kind: "Spend", category: "Groceries", needsReview: false, share: 1 });
    expect(byName("Mystery Shop Oy")).toMatchObject({ kind: "Spend", category: null, needsReview: true });
    expect(byName("From EUR Savings Vault")).toMatchObject({ kind: "Move", to: "Rainy Day" });
    expect(byName("To investment account")).toMatchObject({ kind: "Move", to: "Index Funds" });
    expect(byName("Transfer to MEIKALAINEN MATTI & VIRTANEN LIISA").kind).toBe("Move");
    expect(byName("Payment from MATTI MEIKALAINEN").kind).toBe("Move");
    expect(byName("Apple Pay deposit by *1234").kind).toBe("Move");
    expect(byName("Transfer from FRIEND PERSON")).toMatchObject({ kind: "Spend", needsReview: true });
    expect(byName("Exchanged to USD")).toMatchObject({ kind: "Move", to: "Revolut" });
  });

  it("reads thousands commas, and leaves out a card check of 0.00", () => {
    const head = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";
    const line = (name: string, amount: string, fee = "0.00") => `Card Payment,Current,2026-08-01 10:00:00,2026-08-02 10:00:00,${name},"${amount}",${fee},EUR,COMPLETED,0`;
    const got = parseRevolut([head, line("Rent", "-1,200.50"), line("Check", "0.00"), line("Plan", "0.00", "9.99")].join("\n"));
    expect(got.map((r) => [r.name, r.amount])).toEqual([["Rent", -1200.5], ["Plan", -9.99]]);
    expect(got[0]!.importId).toBe("revolut|Revolut|Current|2026-08-01 10:00:00|-1200.50|Rent");
  });

  it("gives every row a stable import id", () => {
    // Written out: an id that changes shape brings every old line in a second time.
    expect(rows[0]!.importId).toBe("revolut|Revolut|Current|2026-08-01 10:00:00|-42.30|Greengrocer");
    expect(new Set(rows.map((r) => r.importId)).size).toBe(rows.length);
  });
});

describe("joint Revolut", () => {
  const rows = parseRevolut(load("revolut-joint.csv"), "Revolut Joint").map((r) => classify(r, profile));

  it("counts joint spending at 50% and contributions as transfers", () => {
    const s = summarize(rows);
    expect(s.expenses).toBeCloseTo(-(240 + 31.2 + 72.5) / 2, 2);
    expect(s.byCategory["Lodging"]).toBe(-120);
    expect(rows.filter((r) => r.kind === "Move")).toHaveLength(2);
    expect(rows.every((r) => r.share === 0.5)).toBe(true);
  });

  it("flags joint -> partner payments as settlements to review", () => {
    expect(rows.find((r) => r.name.startsWith("Transfer to LIISA"))).toMatchObject({ kind: "Spend", needsReview: true });
  });
});
