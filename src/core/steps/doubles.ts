/**
 * A payment on both a wallet's bill and the bank's own list. The bank usually says the wallet's name, and those
 * lines are left out at the import (parsers/cmb.ts). Sometimes it gives only the shop, or a transfer comes in through
 * the wallet's bank: then the wallet's line says it was this bank's card, and the amount and the day are the same.
 * The bank's line steps back, as the wallet's says more. Whichever file came first, each wallet line answers for one.
 *
 * A credit card's bill (parsers/cmb-card.ts) works the same, by the card's last four digits; none of its lines are
 * left out before, so a payment the wallet's bill doesn't have still counts.
 *
 * The bank's own list can be there twice itself, under two ways to print the account's number (dedupe.ts otherNumber):
 * an import leaves those lines out, and here the ones that came in before it did step back.
 */
import { otherNumber } from "../dedupe";
import { CARD_ID, CARD_PLAN, CARD_PURCHASE } from "../parsers/cmb-card";
import { currentOf, REMOVED, type Core, type Fact } from "../project";
import type { Change } from "../store";
import type { StepContext } from "./context";
import { daysBetween } from "../util";

const WALLETS = ["alipay|", "wechat|"];
const from = (f: Fact, sources: string[]) => f.type === "bank" && sources.some((s) => f.externalId?.startsWith(s));
const cents = (f: Fact) => Math.round(Number(f.data.origAmount) * 100);
const apart = (a: Fact, b: Fact) => Math.abs(daysBetween(a.date, b.date));
/** A plan's whole amount is its first part times their number, so it can be off by a cent for each part. */
const parts = (f: Fact) => (f.data.bankType === CARD_PLAN ? Number(/(\d+)期/.exec(f.data.bankNotes ?? "")?.[1] ?? 0) : 0);

interface Bank {
  lines: string;
  /** Does this wallet line say it was paid with the card the bank's line is of? */
  paidWith: (notes: string, line: Fact) => boolean;
  /** How many days the two may be apart, nearest first. */
  days: (line: Fact) => number[];
}
const BANKS: Bank[] = [
  // The bank may book a late payment the next day.
  { lines: "cmb|", paidWith: (notes) => notes.includes("招商银行储蓄卡"), days: () => [0, 1] },
  // Money given back reaches a card's bill some days later.
  { lines: CARD_ID, paidWith: (notes, l) => notes.includes("招商银行") && notes.includes(`(${l.externalId!.split("|")[1]})`), days: (l) => (cents(l) > 0 ? [0, 1, 3, 7, 15] : [0, 1, 3]) },
];

/** The lines that are there again under another number of the same account. The older one stays, unless only the newer has your answers. */
function underTwoNumbers(core: Core, here: (f: Fact) => boolean): Map<string, Fact> {
  const facts = core.facts.filter((f) => from(f, ["cmb|"]) && here(f)).sort((a, b) => a.created.localeCompare(b.created));
  const numberOf = (f: Fact) => f.externalId!.split("|")[1]!;
  const numbers = [...new Set(facts.map(numberOf))];
  const out = new Map<string, Fact>();
  if (numbers.length < 2) return out;
  const answered = new Set(core.judgments.filter((j) => j.by === "you" && !j.undone).map((j) => j.subjectId));
  const byId = new Map(facts.map((f) => [f.externalId!, f]));
  const older: string[] = [];
  for (const number of numbers) {
    const lines = facts.filter((f) => numberOf(f) === number).map((f) => f.externalId!);
    for (const [id, knownId] of otherNumber(lines, older)) {
      const [f, known] = [byId.get(id)!, byId.get(knownId)!];
      if (answered.has(f.id) && !answered.has(known.id)) out.set(known.id, f);
      else out.set(f.id, known);
    }
    older.push(...lines);
  }
  return out;
}

export function doubles(core: Core, ctx: Pick<StepContext, "id">): Change[][] {
  const current = currentOf(core.judgments);
  const here = (f: Fact) => current("fact", f.id, "ignore")?.value !== REMOVED;
  const out: Change[][] = [];
  const twice = underTwoNumbers(core, here);
  for (const [id, f] of twice)
    if (!current("fact", id, "ignore")) out.push([{ op: "judge", judgment: { of: id, field: "ignore", value: true, by: "rule", batch: ctx.id(), confidence: 1, reason: `The same line as on another statement of this account: ${f.data.bankText ?? ""}` } }]);
  for (const bank of BANKS) {
    let left = core.facts.filter((f) => from(f, [bank.lines]) && here(f) && !twice.has(f.id)).sort((a, b) => a.date.localeCompare(b.date));
    if (!left.length) continue;
    const wallet = core.facts.filter((f) => from(f, WALLETS) && here(f));
    // A purchase split afterwards is on the card's bill itself too.
    const bought = left.filter((f) => f.data.bankType === CARD_PURCHASE);
    const used = new Set<string>();
    const same = (b: Fact, w: Fact) =>
      w.account === b.account && w.data.origCurrency === b.data.origCurrency && Math.abs(cents(w) - cents(b)) <= parts(b) &&
      (from(w, [CARD_ID]) ? w.externalId!.split("|")[1] === b.externalId!.split("|")[1] : bank.paidWith(String(w.data.bankNotes ?? ""), b));
    // The nearest day first, for all of them, so a line doesn't take the one that belongs to another.
    for (const near of [0, 1, 3, 7, 15])
      left = left.filter((b) => {
        if (!bank.days(b).includes(near)) return true;
        const w = [...wallet, ...(parts(b) ? bought : [])].find((x) => !used.has(x.id) && apart(b, x) <= near && same(b, x));
        if (!w) return true;
        used.add(w.id);
        // What you said about the line yourself stands.
        if (!current("fact", b.id, "ignore") && current("fact", b.id, "kind")?.by !== "you")
          out.push([{ op: "judge", judgment: { of: b.id, field: "ignore", value: true, by: "rule", batch: ctx.id(), confidence: 1, reason: `Also on ${from(w, WALLETS) ? "the wallet's bill" : "this card's bill"}: ${w.data.bankText ?? ""}` } }]);
        return false;
      });
  }
  return out;
}
