/**
 * Which of the lines with one person cancel out: money lent and given back, passed on, or swapped for another
 * currency. Compared in the currency it was paid in, so a changed rate doesn't leave a remainder.
 */
import { daysBetween } from "../util";
import type { Line } from "./places";

/** Two equal amounts further apart than this are more likely two different things. */
export const PAIR_DAYS = 120;

/** A swap is given back within days, at about that day's rate. */
export const SWAP_DAYS = 7;
const SWAP_OFF = 0.04;

/** Small change left over in a run of payments (500 there, 499.60 back). */
const even = (sum: number, largest: number) => Math.abs(sum) <= largest / 1000;

/** Money with someone that may still come back: nothing says what it was, or you said it will. */
const open = (l: Line) => l.parts.length === 1 && l.parts[0]!.place.in === "with" && (!l.parts[0]!.why || l.parts[0]!.why === "said");

/** The ids of the lines that cancel out, one list for each group that comes to nothing. `lines`: with one person. */
export function cancelled(lines: Line[]): string[][] {
  const out: string[][] = [];
  const currencies = new Set(lines.map((l) => l.paid.currency));
  for (const currency of currencies) {
    let left = lines.filter((l) => open(l) && l.paid.currency === currency).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    // The same amount there and back, the nearest first.
    const pairs = left
      .flatMap((a, i) => left.slice(i + 1).filter((b) => a.paid.cents === -b.paid.cents).map((b) => ({ a, b, days: daysBetween(a.date, b.date) })))
      .filter((p) => p.days <= PAIR_DAYS)
      .sort((x, y) => x.days - y.days);
    const used = new Set<string>();
    for (const { a, b } of pairs) {
      if (used.has(a.id) || used.has(b.id)) continue;
      used.add(a.id).add(b.id);
      out.push([a.id, b.id]);
    }
    left = left.filter((l) => !used.has(l.id));
    // Several there, one back: a run of lines that comes to nothing.
    for (let i = 0; i < left.length; i++) {
      let sum = 0;
      for (let k = i; k < left.length && daysBetween(left[i]!.date, left[k]!.date) <= PAIR_DAYS; k++) {
        sum += left[k]!.paid.cents;
        const run = left.slice(i, k + 1);
        if (k === i || !even(sum, Math.max(...run.map((l) => Math.abs(l.paid.cents))))) continue;
        out.push(run.map((l) => l.id));
        i = k;
        break;
      }
    }
  }
  // One currency for another: worth about the same, within days.
  const done = new Set(out.flat());
  const rest = lines.filter((l) => open(l) && !done.has(l.id));
  const swaps = rest
    .flatMap((a, i) => rest.slice(i + 1).filter((b) => a.paid.currency !== b.paid.currency && a.cents * b.cents < 0).map((b) => ({ a, b, days: Math.abs(daysBetween(a.date, b.date)), off: Math.abs(a.cents + b.cents) / Math.max(Math.abs(a.cents), Math.abs(b.cents)) })))
    .filter((p) => p.days <= SWAP_DAYS && p.off <= SWAP_OFF)
    .sort((x, y) => x.days - y.days || x.off - y.off);
  for (const { a, b } of swaps) {
    if (done.has(a.id) || done.has(b.id)) continue;
    done.add(a.id).add(b.id);
    out.push([a.id, b.id]);
  }
  return out;
}
