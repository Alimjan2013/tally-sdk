/** Which bank lines tally already has, when the same line can come from a statement and from the bank sync. */
import type { Fact } from "./project";
import type { RawRow } from "./types";
import { addDays } from "./util";

/**
 * Wise's own reference for a row ("BALANCE-1000000001", "TRANSFER-1000000002", "CARD-1000000003"):
 * the Wise CSV keeps it in the import id (wise|EUR|<ref>|DEBIT), the bank API in the entry id
 * (eb|Wise|<account>.<ref>). The API lists a transfer's fee as FEE-<ref>; the CSV folds it into the transfer.
 */
export function wiseRef(importId: string | null | undefined): string | null {
  if (!importId) return null;
  const ref = importId.startsWith("eb|Wise|") ? importId.slice(8).replace(/^[^.]*\./, "") : importId.startsWith("wise|") ? importId.split("|")[2] : null;
  return ref ? ref.replace(/^FEE-/, "") : null;
}

/**
 * The part of an import id that names the bank line itself, without text the bank may change between two
 * exports. Revolut ids end with the description, which Revolut sometimes rewrites later ("Shop Oy" becomes
 * "Vfi Shop Oy"); the start time to the second, the product and the amount stay the same.
 */
export function lineKey(importId: string): string {
  return importId.startsWith("revolut|") ? importId.split("|").slice(0, 5).join("|") : importId;
}

/**
 * China Merchants Bank prints the account's number in full on one statement and hides most of it on the next, so the
 * ids of one account's lines (cmb|<number>|<date>|<currency>|<cents>|<balance after it>, parsers/cmb.ts) can differ in
 * the number alone. Which of `ids` are the same line as one of `known` under another number: id -> known id.
 *
 * You may have two accounts there, and a line of each can look the same. So two numbers are one account only when more
 * lines are the same, to the balance after each, than are missing on one side though they fall inside the other's days.
 * A statement can stop in the middle of a day, so its first and last day prove nothing.
 */
export function otherNumber(ids: string[], known: string[]): Map<string, string> {
  const read = (list: string[]) => {
    const numbers = new Map<string, Map<string, string>>();
    for (const id of list.filter((id) => id.startsWith("cmb|"))) {
      const [, number, ...line] = id.split("|");
      numbers.set(number!, (numbers.get(number!) ?? new Map<string, string>()).set(line.join("|"), id));
    }
    return numbers;
  };
  const dayOf = (line: string) => line.slice(0, 10);
  /** How many of `a`'s lines should be among `b`'s, by their day, and aren't. */
  const missing = (a: string[], b: Map<string, string>) => {
    const days = [...b.keys()].map(dayOf).sort();
    return a.filter((line) => !b.has(line) && dayOf(line) > days[0]! && dayOf(line) < days.at(-1)!).length;
  };
  const [mine, theirs] = [read(ids), read(known)];
  const out = new Map<string, string>();
  for (const [number, lines] of mine)
    for (const [other, then] of theirs) {
      if (other === number) continue;
      const same = [...lines.keys()].filter((line) => then.has(line));
      // A line known under its own number came with another statement: it says nothing about this one.
      const fresh = [...lines.keys()].filter((line) => !theirs.get(number)?.has(line));
      if (same.length > missing(fresh, then) + missing([...then.keys()], lines)) for (const line of same) out.set(lines.get(line)!, then.get(line)!);
    }
  return out;
}

/**
 * Drops bank rows that are already in tally from a CSV or screenshot import: the same Wise reference,
 * or the same account, amount and currency within 3 days (a statement may show the purchase day, the bank API the
 * booking day). Each statement row stands in for one bank row, the closest in date.
 */
export function withoutCsvDuplicates(rows: RawRow[], existing: { date: string; amount: number; currency?: string | null; importId?: string | null }[], days = 3): RawRow[] {
  const left = existing.map((e) => ({ ...e, used: false }));
  const dist = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400_000;
  const otherCurrency = (a?: string | null, b?: string | null) => !!a && !!b && a.toUpperCase() !== b.toUpperCase();
  // By reference first, so a line that is spoken for can't also stand in for another one of the same amount.
  const byRef = new Set<RawRow>();
  for (const r of rows) {
    const ref = wiseRef(r.importId);
    for (const e of left) if (ref && wiseRef(e.importId) === ref) byRef.add(r), (e.used = true);
  }
  return rows.filter((r) => {
    if (byRef.has(r)) return false;
    let best: (typeof left)[number] | null = null;
    for (const e of left) {
      if (e.used || Math.abs(e.amount - r.amount) > 0.005 || otherCurrency(e.currency, r.currency) || dist(e.date, r.date) > days) continue;
      if (!best || dist(e.date, r.date) < dist(best.date, r.date)) best = e;
    }
    if (best) best.used = true;
    return !best;
  });
}

/**
 * The other direction: statement rows (a CSV, a screenshot) that the bank sync already brought in. Same test
 * as withoutCsvDuplicates, against the synced lines of the same account. Returns the import ids to skip, so
 * the preview can show them as already there and the import leaves them out.
 */
export function alreadySynced(rows: RawRow[], facts: Fact[], days = 3): Set<string> {
  const out = new Set<string>();
  const statement = rows.filter((r) => !r.importId.startsWith("eb|"));
  for (const account of new Set(statement.map((r) => r.account))) {
    const mine = statement.filter((r) => r.account === account);
    const dates = mine.map((r) => r.date).sort();
    const [from, to] = [addDays(dates[0], -days), addDays(dates.at(-1)!, days)];
    const synced = facts
      .filter((f) => f.type === "bank" && f.account === account && (f.externalId ?? "").startsWith("eb|") && f.date >= from && f.date <= to)
      .map((f) => ({ date: f.date, amount: (f.data.origAmount ?? f.amount) as number, currency: f.data.origCurrency ?? f.currency, importId: f.externalId }))
      .filter((e) => e.amount != null);
    const kept = new Set(withoutCsvDuplicates(mine, synced, days));
    for (const r of mine) if (!kept.has(r)) out.add(r.importId);
  }
  return out;
}

/**
 * A payment written down by hand ("hand|...") and then on a bank's list too is one payment: which of those facts each
 * new line stands for (same account, amount and currency, at most `days` apart, the closest; each at most once).
 */
export function writtenByHand(rows: RawRow[], facts: Fact[], days = 4): Map<string, Fact> {
  const left = new Set(facts.filter((f) => f.externalId?.startsWith("hand|")));
  const out = new Map<string, Fact>();
  if (!left.size) return out;
  const apart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400_000;
  for (const r of rows) {
    const near = [...left]
      .filter((f) => f.account === r.account && Math.abs(Number(f.data.origAmount ?? f.amount) - r.amount) < 0.005 && (f.data.origCurrency ?? f.currency) === (r.currency || f.currency) && apart(f.date, r.date) <= days)
      .sort((a, b) => apart(a.date, r.date) - apart(b.date, r.date))[0];
    if (!near) continue;
    left.delete(near);
    out.set(r.importId, near);
  }
  return out;
}
