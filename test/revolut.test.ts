import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCsv } from "../src/core/csv";
import { parseRevolut } from "../src/core/parsers/revolut";
import { summarize } from "../src/core/rules";
import { classify } from "./helpers/classify";
import { knowFor } from "./helpers/know";

const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i });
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
    expect(byName("Prisma")).toMatchObject({ kind: "Spend", category: "Groceries & Food", needsReview: false, share: 1 });
    expect(byName("Mystery Shop Oy")).toMatchObject({ kind: "Spend", category: null, needsReview: true });
    expect(byName("From EUR Flexible Cash Funds")).toMatchObject({ kind: "Move", to: "Revolut Savings" });
    expect(byName("To investment account")).toMatchObject({ kind: "Move", to: "Revolut Invest" });
    expect(byName("Transfer to MEIKALAINEN MATTI & VIRTANEN LIISA").kind).toBe("Move");
    expect(byName("Payment from MATTI MEIKALAINEN").kind).toBe("Move");
    expect(byName("Apple Pay deposit by *1234").kind).toBe("Move");
    expect(byName("Transfer from FRIEND PERSON")).toMatchObject({ kind: "Spend", needsReview: true });
    expect(byName("Exchanged to USD")).toMatchObject({ kind: "Move", to: "Revolut" });
  });

  it("gives every row a stable import id", () => {
    const again = parseRevolut(load("revolut-personal.csv"));
    expect(again.map((r) => r.importId)).toEqual(rows.map((r) => r.importId));
    expect(new Set(rows.map((r) => r.importId)).size).toBe(rows.length);
  });
});

describe("joint Revolut", () => {
  const rows = parseRevolut(load("revolut-joint.csv"), "Revolut Joint").map((r) => classify(r, profile));

  it("counts joint spending at 50% and contributions as transfers", () => {
    const s = summarize(rows);
    expect(s.expenses).toBeCloseTo(-(1405 + 23.35 + 95.8) / 2, 2);
    expect(s.byCategory["Housing & Rent"]).toBe(-702.5);
    expect(rows.filter((r) => r.kind === "Move")).toHaveLength(2);
    expect(rows.every((r) => r.share === 0.5)).toBe(true);
  });

  it("flags joint -> partner payments as settlements to review", () => {
    expect(rows.find((r) => r.name.startsWith("Transfer to LIISA"))).toMatchObject({ kind: "Spend", needsReview: true });
  });
});
