/**
 * Calling it even: the little that is left between you and someone is closed. What they still had of yours is spent,
 * what you still had of theirs is earned, on the payment it was part of, so every total stays a sum of payments.
 */
import { entriesOn } from "../debts";
import type { Loaded } from "../view";
import type { Line } from "./places";
import { openBy } from "./read";

export interface EvenPlan {
  /** The payments still open with them: nobody has anything of these any more. */
  open: Line[];
  /** The payment the leftover counts on. `split`: a cost you split, so your part of it goes up. Null: no payment is behind it, so it is only cleared. */
  on: { line: Line; split: boolean; category?: string | null } | null;
}

/** `left`: above 0 they have money of yours, in cents. */
export function evenPlan(l: Loaded, lines: Line[], who: { name: string; id: string }, left: number): EvenPlan {
  const open = openBy(lines).get(who.name) ?? [];
  // Money you gave can be spent, money you got can be earned; never the other way round. The newest that is big enough.
  const fits = (list: Line[]) => {
    const same = list.filter((x) => x.cents * left < 0).sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    return same.find((x) => Math.abs(x.cents) >= Math.abs(left)) ?? same[0];
  };
  const booked = (x: Line) => x.parts.length === 1 && x.parts[0]!.place.in === "with" && x.parts[0]!.why === "split" && x.parts[0]!.place.who === who.name && entriesOn(l, x.id, ["lent", "repaid"]).length > 0;
  const line = fits(open) ?? fits(lines.filter(booked));
  if (line) return { open, on: { line, split: false } };
  if (left < 0) return { open, on: null };
  const theirs = (x: Line) => -x.parts.reduce((s, p) => s + (p.place.in === "with" && p.place.who === who.name && p.why === "split" ? p.cents : 0), 0);
  const cost = lines
    .filter((x) => theirs(x) >= left && entriesOn(l, x.id, ["split"]).some((j) => j.subjectId === who.id))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))[0];
  return { open, on: cost ? { line: cost, split: true, category: l.rows.find((t) => t.id === cost.id)!.category } : null };
}
