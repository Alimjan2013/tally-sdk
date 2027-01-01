/**
 * The rows as every list, total and report shows them: each payment is what its money's place says (read.ts), so a
 * transfer nobody has explained is with that person instead of spent, and your answer about it counts everywhere.
 * What the steps decided stays on the rows of the projection; they keep working on those.
 */
import { knowFrom } from "../know";
import { isMove, isWaiting, isWithPerson, laidOutCents, myAmount, type Txn } from "../report";
import { PERSON } from "../types";
import { fromCents, toCents } from "../util";
import type { Loaded } from "../view";
import type { Line } from "./places";
import { readLines } from "./read";

const kept = new WeakMap<Loaded, Txn[]>();

export function countedRows(l: Loaded): Txn[] {
  const known = kept.get(l);
  if (known) return known;
  const { accounts } = knowFrom(l.things);
  const lines = new Map(readLines(l).map((x) => [x.id, x]));
  const rows = l.rows.map((t) => {
    const x = lines.get(t.id);
    // Money in nobody has explained waits; what nobody has filed is a question, not a move.
    const open = !x?.answered && !x?.returned && (isWaiting(t) || t.kind === null);
    if (!x || open) return t;
    // It is asked as one question, with the payment it gives back (PlacesView.returned), or not at all.
    return counted(x.returned && t.needsReview ? { ...t, needsReview: false } : t, x, accounts);
  });
  kept.set(l, rows);
  return rows;
}

function counted(t: Txn, x: Line, accounts: Parameters<typeof laidOutCents>[1]): Txn {
  const outside = x.parts.filter((p) => p.place.in === "outside");
  const amount = outside.reduce((s, p) => s + p.cents, 0);
  const lent = lentIn(x);
  const as = outside.find((p) => p.cents) ?? outside[0];
  let row = t;
  if (as?.place.in === "outside") {
    const kind = as.place.income ? "Earn" : "Spend";
    if (t.kind !== kind || t.category !== as.place.category) row = { ...t, kind, category: as.place.category, to: null };
  } else if (x.parts.some((p) => p.place.in === "with" || p.why === "even")) {
    if (!isWithPerson(t)) row = { ...t, kind: "Move", category: null, to: PERSON };
  } else if (!isMove(t) || isWithPerson(t)) row = { ...t, kind: "Move", category: null, to: null };
  const mine = isMove(row) ? 0 : toCents(myAmount(row));
  return mine === amount && laidOutCents(row, accounts) === lent ? row : { ...row, counted: { amount: fromCents(amount), lent: fromCents(lent) } };
}

/** What a line left with other people, in cents. Calling it even, or a rate that moved before it came back, doesn't bring it back to you. */
function lentIn(x: Line): number {
  const [first] = x.parts;
  const theirs = first!.place.in === "with" || first!.why === "even" ? x.parts.filter((p) => p.place.in !== "outside") : x.parts.filter((p) => p.place.in === "with");
  return -theirs.reduce((s, p) => s + p.cents, 0) + 0;
}
