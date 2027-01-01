/**
 * Did a sync change a month by a lot? The steps decide on their own, so a wrong guess can move a total while nobody
 * looks. This compares the books from before a sync with those after it and names the payments behind a large change.
 * It changes nothing and doesn't know which rule was wrong, so it also catches what nobody thought of.
 *
 * Quiet on purpose. A new line that simply adds itself (a purchase costs, a salary earns) is what a sync is for, however
 * late it comes, and what you changed yourself is no surprise. What counts is the rest: a payment tally knew that counts
 * differently now, and a new one that takes off a total.
 */
import type { Alert, Found } from "./alerts";
import { about, homeCurrency } from "./currency";
import { countedRows } from "./places/counted";
import type { Core } from "./project";
import { isSaving, isWaiting, monthOf, myAmount, type Txn } from "./report";
import { daysBetween, fromCents, toCents } from "./util";
import { viewOf } from "./view";

export const TOTALS = ["spent", "income", "saved"] as const;
export type Total = (typeof TOTALS)[number];

/** What a payment adds to a total: `was` before the sync (null: it is new), `now` after it (null: it is gone). */
export interface JumpRow {
  id: string;
  date: string;
  name: string;
  was: number | null;
  now: number | null;
}
export interface Jump {
  total: Total;
  /** The month's total before and after. */
  was: number;
  now: number;
  /** The payments behind it, the largest first. */
  rows: JumpRow[];
  /** How many more there are than `rows` lists. */
  more: number;
}
/** `detail` of a `total_jumped` alert: one month, the total that moved most first. */
export interface JumpDetail {
  month: string;
  currency: string;
  jumps: Jump[];
}

/** A change is large from this many euros (in your home currency), and from this part of what the month came to. */
export const JUMP_MIN = 200;
export const JUMP_PART = 0.15;
const LISTED = 5;
/** How far apart the two sides of one move can be. */
const SIDES_DAYS = 4;

/** What a row adds to each total, in cents: together these are the month's numbers (report.ts). */
function addsTo(t: Txn | undefined): Record<Total, number> {
  const mine = t ? toCents(myAmount(t)) : 0;
  return { spent: t?.kind === "Spend" ? -mine + 0 : 0, income: t?.kind === "Earn" ? mine : 0, saved: t && isSaving(t) ? -mine + 0 : 0 };
}

/** A new line that adds itself to a total the way its money went: out is a cost or savings, in is income or savings taken out. */
const plain = (t: Txn, total: Total, cents: number) => ((t.amountHome ?? 0) < 0 ? total !== "income" && cents >= 0 : total === "income" ? cents >= 0 : total === "saved" && cents <= 0);

/** Not decided or valued yet, so it counted nowhere: being filed for the first time is as good as new. */
const open = (t: Txn | undefined) => !t || t.kind === null || t.amountHome === null || (isWaiting(t) && !t.counted);

/** The payments you decided something about after `since`, a set of judgments: what they do now is your doing. */
const yours = (core: Core, since: ReadonlySet<string>) => new Set(core.judgments.filter((j) => j.by === "you" && !since.has(j.id)).map((j) => (j.field === "debt" ? j.value?.txn : j.subjectId)));

interface Moved {
  was: number;
  now: number;
  /** The part of the change that is a surprise. */
  odd: number;
  rows: (JumpRow & { by: number; odd: boolean })[];
}

/** Every month a sync changed by a lot, with the payments behind it. */
export function findJumps(before: Core, after: Core): JumpDetail[] {
  if (before === after) return [];
  const [had, has] = [before, after].map((c) => new Map(countedRows(viewOf(c)).map((t) => [t.id, t]))) as [Map<string, Txn>, Map<string, Txn>];
  const mine = yours(after, new Set(before.judgments.map((j) => j.id)));
  const isNew = [...has.values()].filter((t) => open(had.get(t.id)));
  /** A new line, as what it adds: plain, unless it is the other side of one that isn't (the joint account pays you back: half a cost there, all of it off here). */
  const expected = (t: Txn, total: Total, by: number) => plain(t, total, by) && !isNew.some((o) => o.account !== t.account && toCents(o.amountHome ?? 0) === -toCents(t.amountHome!) && Math.abs(daysBetween(o.date, t.date)) <= SIDES_DAYS && !plain(o, total, addsTo(o)[total]));
  const months = new Map<string, Record<Total, Moved>>();
  const of = (month: string) => months.get(month) ?? months.set(month, Object.fromEntries(TOTALS.map((t) => [t, { was: 0, now: 0, odd: 0, rows: [] }])) as unknown as Record<Total, Moved>).get(month)!;
  for (const id of new Set([...had.keys(), ...has.keys()])) {
    const [old, now] = [had.get(id), has.get(id)];
    // One whose date moved to another month left the one and is new in the other.
    for (const month of new Set([old, now].flatMap((t) => (t?.date ? [monthOf(t.date)] : [])))) {
      const [x, y] = [old, now].map((t) => (t?.date && monthOf(t.date) === month ? t : undefined));
      const [was, is] = [addsTo(x), addsTo(y)];
      for (const total of TOTALS) {
        const m = of(month)[total];
        m.was += was[total];
        m.now += is[total];
        const by = is[total] - was[total];
        if (!by) continue;
        const odd = !mine.has(id) && !(open(old) && now && expected(now, total, by));
        if (odd) m.odd += by;
        m.rows.push({ id, date: (y ?? x)!.date, name: (y ?? x)!.name, was: x ? fromCents(was[total]) : null, now: y ? fromCents(is[total]) : null, by, odd });
      }
    }
  }
  const currency = homeCurrency(after.things);
  const least = toCents(about(JUMP_MIN, currency));
  return [...months].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([month, totals]) => {
    const jumps = TOTALS.map((total) => ({ total, ...totals[total] }))
      .filter((m) => Math.abs(m.odd) >= Math.max(least, Math.abs(m.was) * JUMP_PART))
      .sort((a, b) => Math.abs(b.odd) - Math.abs(a.odd))
      .map(({ total, was, now, rows }): Jump => {
        // The surprises, then new lines large enough to be a side of the same mistake. Small change isn't worth a line.
        const large = rows.filter((r) => Math.abs(r.by) >= Math.max(...rows.filter((x) => x.odd).map((x) => Math.abs(x.by))) / 10);
        const list = [...large].sort((a, b) => Number(b.odd) - Number(a.odd) || Math.abs(b.by) - Math.abs(a.by));
        return { total, was: fromCents(was), now: fromCents(now), rows: list.slice(0, LISTED).map(({ by: _, odd: __, ...r }) => r), more: Math.max(0, list.length - LISTED) };
      });
    return jumps.length ? [{ month, currency, jumps }] : [];
  });
}

/** Each as a notice. `at` tells two syncs that changed the same month apart: having seen one doesn't hide the next. */
export const jumpAlerts = (found: JumpDetail[], at: string): Found[] => found.map((d) => ({ kind: "total_jumped", subject: d.month, ref: at, detail: { ...d } }));

/** Nothing left to look at: each payment it names counts differently by now, or you have decided about it since. */
export function jumpSettled(core: Core, a: Pick<Alert, "detail" | "firstSeen">): boolean {
  const mine = yours(core, new Set(core.judgments.filter((j) => j.created <= a.firstSeen).map((j) => j.id)));
  const now = new Map(countedRows(viewOf(core)).map((t) => [t.id, t]));
  return (a.detail as unknown as JumpDetail).jumps.every(({ total, rows }) => rows.every((r) => mine.has(r.id) || addsTo(now.get(r.id))[total] !== toCents(r.now ?? 0)));
}
