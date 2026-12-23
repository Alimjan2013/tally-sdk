/**
 * This code is read by others, so no line of anyone's real money may be in it: not in a test, a fixture or a comment.
 * A real statement gives itself away by its numbers, so made-up ones have to look made up:
 *
 *   - 8 digits or more in a row (an order, card, account or transfer number): the same digit at least four times running
 *     ("6200000000001234"), or 12345678. A day in front ("20260104" + a few digits) is fine.
 *   - an email address: at example.com, or a name ending in .example or .test (or a noreply sender).
 *   - an account number (IBAN): one whose check digits are wrong, so it is nobody's.
 *   - an amount in test/fixtures: whole tens of cents ("29.90"). A pasted statement has nine in ten that aren't.
 *
 * It can't know a real name, date or round amount. For those, put your own words, one a line, in TALLY_PRIVATE_WORDS
 * (a secret of the repository, or your shell): any of them anywhere fails, and the message says where, never which.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const SKIP = new Set(["node_modules", ".git", "bun.lock"]);
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    if (SKIP.has(n)) return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|js|json|jsonc|csv|txt|md|sql|yml|sh)$/.test(n) ? [p] : [];
  });

const MAX_INT = String(2 ** 31 - 1);
const madeUpNumber = (digits: string) => {
  const rest = digits.replace(/^20\d\d(0[1-9]|1[0-2])([0-2]\d|3[01])/, "");
  return rest.length < 8 || /(\d)\1{3}/.test(rest) || rest.includes("12345678") || digits === MAX_INT;
};
const madeUpEmail = (email: string) => /@(.*\.)?(example(\.com)?|test)$/i.test(email) || /noreply@/i.test(email);
/** ISO 13616: moved to the back and read as a number, a real one leaves 1 when divided by 97. */
const realIban = (text: string) => {
  const s = text.replace(/ /g, "");
  if (s.length < 15 || s.length > 34) return false;
  return [...(s.slice(4) + s.slice(0, 4))].reduce((n, c) => Number(`${n}${parseInt(c, 36)}`) % 97, 0) === 1;
};

function problems(text: string, fixture: boolean, words: string[] = []): string[] {
  return text.split("\n").flatMap((line, i) => {
    const found = [
      ...(line.match(/\d{8,}/g) ?? []).filter((n) => !madeUpNumber(n)).map(() => "a long number that could be real"),
      ...(line.match(/[\w.%+-]+@[a-z\d.-]+\.[a-z]{2,}/gi) ?? []).filter((e) => !madeUpEmail(e)).map(() => "an email address that could be real"),
      ...(line.match(/\b[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){2,7}(?: ?[A-Z\d]{1,3})?\b/g) ?? []).filter(realIban).map(() => "an account number that could be real"),
      ...(fixture ? (line.match(/(?<![\d.:])\d+\.\d{2}(?![\d.:])|(?<=[;"]-?)\d+,\d{2}(?=[;"]|$)/g) ?? []) : []).filter((a) => !a.endsWith("0")).map(() => "an amount to the cent in a fixture"),
      ...words.filter((w) => line.toLowerCase().includes(w.toLowerCase())).map(() => "one of TALLY_PRIVATE_WORDS"),
    ];
    return found.map((what) => `${i + 1}: ${what}`);
  });
}

describe("no real data", () => {
  it("everything here is made up, and looks it", () => {
    const words: string[] = String(process.env.TALLY_PRIVATE_WORDS ?? "").split("\n").map((w: string) => w.trim()).filter((w: string) => w.length > 2);
    const hits = walk(ROOT).flatMap((f) => problems(readFileSync(f, "utf8"), f.includes(join("test", "fixtures")), words).map((p) => `${relative(ROOT, f)}:${p}`));
    expect(hits, "make up the number, name or address (see the top of test/no-real-data.test.ts)").toEqual([]);
  });

  it("finds what a pasted statement has", () => {
    // Put together here, so this file has none of it itself.
    const digits = (n: number) => Array.from({ length: n }, (_, i) => (i * 7 + 3) % 10).join("");
    const country = ["G", "B"].join("");
    expect(problems(`TRANSFER-${digits(9)}`, false)).toHaveLength(1);
    expect(problems(`2026010422008 and 6200000000001234 and ${["robin", "x.test"].join("@")}`, false)).toEqual([]);
    expect(problems(["someone", "mail.com"].join("@"), false)).toHaveLength(1);
    // Of every pair of check digits only one makes this an account that could exist.
    const ibans = Array.from({ length: 97 }, (_, i) => `${country}${String(i + 2).padStart(2, "0")} TEST ${"1111 ".repeat(3)}22`);
    expect(ibans.filter((iban) => problems(iban, false).length)).toHaveLength(1);
    expect(problems("2026-11-09,Shop,-14.37", true)).toHaveLength(1);
    expect(problems("2026-11-09,Shop,-14.30", true)).toEqual([]);
    expect(problems("lunch with Someone Secret", false, ["someone secret"])).toEqual(["1: one of TALLY_PRIVATE_WORDS"]);
  });
});
