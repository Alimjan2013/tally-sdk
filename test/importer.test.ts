import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectBank, previewLines, statementLabel } from "../src/core/importer";
import { classifyRows } from "../src/core/ingest";
import { parseStatement } from "../src/core/parsers";
import { knowFor } from "./helpers/know";

const profile = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i });
const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");

describe("detectBank", () => {
  it("tells each statement apart from its contents", () => {
    expect(detectBank("account-statement.csv", load("revolut-personal.csv"), profile)).toBe("revolut");
    expect(detectBank("account-statement (1).csv", load("revolut-joint.csv"), profile)).toBe("revolut-joint");
    expect(detectBank("statement_1_EUR.csv", load("wise-eur.csv"), profile)).toBe("wise");
    expect(detectBank("statement_2_DKK.csv", load("wise-dkk.csv"), profile)).toBe("wise");
    expect(detectBank("ocr.csv", load("spankki.csv"), profile)).toBe("spankki");
  });

  it("trusts a file name that says joint", () => {
    expect(detectBank("joint_2026-08.csv", load("revolut-personal.csv").split("\n").slice(0, 3).join("\n"))).toBe("revolut-joint");
  });

  it("falls back to personal Revolut without a partner pattern", () => {
    expect(detectBank("a.csv", load("revolut-joint.csv"))).toBe("revolut");
  });

  it("returns null for other files", () => {
    expect(detectBank("notes.csv", "foo,bar\n1,2\n")).toBeNull();
    expect(detectBank("empty.csv", "")).toBeNull();
  });
});

describe("previewLines", () => {
  it("counts new, duplicate and review rows without writing", () => {
    const csv = load("revolut-personal.csv");
    const all = classifyRows(parseStatement("revolut", csv), profile).rows;
    const existing = new Set([all[0].importId, all[1].importId]);
    const p = previewLines("revolut", parseStatement("revolut", csv), csv, profile, existing);
    expect(p.label).toBe("Revolut");
    expect(p.total).toBe(all.length);
    expect(p.duplicates).toBe(2);
    expect(p.fresh).toBe(all.length - 2);
    expect(p.needsReview).toBe(all.filter((r) => r.needsReview && !existing.has(r.importId)).length);
    expect(p.rows.filter((r) => r.duplicate)).toHaveLength(2);
    expect(p.from! <= p.to!).toBe(true);
  });

  it("names Wise files by currency and keeps the closing balance", () => {
    expect(statementLabel("wise", load("wise-dkk.csv"))).toBe("Wise DKK");
    const p = previewLines("wise", parseStatement("wise", load("wise-eur.csv")), load("wise-eur.csv"), profile, new Set());
    expect(p.label).toBe("Wise EUR");
    expect(p.closing[0]).toMatchObject({ account: "Wise", currency: "EUR" });
  });
});

describe("empty Wise files", () => {
  it("take the currency from the file name", () => {
    const header = load("wise-eur.csv").split("\n")[0];
    expect(statementLabel("wise", header, "statement_33333333_GBP_2026-08-01_2026-11-29.csv")).toBe("Wise GBP");
  });
});
