import { daysBetween, addMonth, shareCents, toCents, fromCents } from "./util";
import { isJoint, type AccountDef } from "./accounts";
import type { About } from "./rule-engine";
import { PERSON, type Account, type Kind } from "./types";

/** A ledger row as the dashboard and table see it (read back from Notion, or demo data). */
export interface Txn {
  id: string;
  date: string; // YYYY-MM-DD
  /** The name shown. You can rename a row; the bank's own text is then kept in bankName. */
  name: string;
  /** The bank's text for this row, when it was renamed. Matching and merchant rules use this. */
  bankName?: string;
  account: Account | null;
  /** Signed EUR amount: money out is negative. Null when the row has no EUR value yet. */
  amountHome: number | null;
  kind: Kind | null;
  category: string | null;
  /** Move only: the savings or investment account it went to (or came from), or "person". */
  to?: string | null;
  share: number;
  needsReview: boolean;
  notes: string;
  /** Linked to the other side of an own-account transfer. */
  matched: boolean;
  /** Group (trip, gift, shared bill) this row belongs to: Notion page id. */
  group?: string | null;
  /** Trip tag (trips table): the trip this row belongs to, whatever its date. */
  trip?: string | null;
  /** Amount and currency as charged, when the bank kept them (Wise, Revolut foreign accounts). */
  origAmount?: number | null;
  origCurrency?: string | null;
  /** How many receipt lines are linked to this row (0 when none). */
  receiptItems?: number;
  /** Money with a person, not a shop (from the rule that decided it at import). */
  about?: About;
}

/** The bank's own text for a row: what matching and merchant rules go by, even after a rename. */
export const bankText = (t: { name: string; bankName?: string }) => t.bankName || t.name;

/**
 * What you told tally about your categories (category things' data):
 * `apart` ones get their own line in every report (e.g. money you send to family) and are never subscriptions;
 * `everyday` ones (e.g. groceries) are never taken for subscriptions either.
 */
/**
 * The categories tally files into on its own, when you said which (category thing data `answer`):
 *   gift      the Inbox's "Gift" (paid to someone close)          gift-in   "A gift to me"
 *   refund    "A refund from a shop"                               payback   the joint account paying one of you back
 *   move      money moved between your own places                  other-spend  spending no merchant category fits
 * Without one, tally leaves the category for you to pick.
 */
export type CategoryAnswer = "gift" | "gift-in" | "refund" | "payback" | "move" | "other-spend";
export interface CategoryTags {
  apart: string[];
  everyday: string[];
  answers?: Partial<Record<CategoryAnswer, string>>;
}
export const NO_TAGS: CategoryTags = { apart: [], everyday: [] };
/** What a report needs to know about you: your category tags and your accounts (a `Know` will do). */
export interface ReportKnow {
  tags?: CategoryTags;
  accounts?: AccountDef[];
  /** Your home currency (for text that names amounts); default EUR. */
  currency?: string;
}
export const categoryTags = (things: { type: string; name: string; archived?: boolean; data: Record<string, any> }[]): CategoryTags => {
  const cats = things.filter((t) => t.type === "category" && !t.archived);
  const answers: Partial<Record<CategoryAnswer, string>> = {};
  for (const t of [...cats].sort((a, b) => a.name.localeCompare(b.name))) if (t.data.answer && !answers[t.data.answer as CategoryAnswer]) answers[t.data.answer as CategoryAnswer] = t.name;
  return { apart: cats.filter((t) => t.data.apart).map((t) => t.name).sort(), everyday: cats.filter((t) => t.data.everyday).map((t) => t.name).sort(), answers };
};

type KindOf = Pick<Txn, "kind" | "amountHome"> & { account?: Account | null; to?: string | null };
/** Money spent: a Spend row with money out. */
export const isExpense = (t: KindOf) => t.kind === "Spend" && (t.amountHome ?? 0) <= 0;
/** Money back: a refund, or someone paying you back. A Spend row with money in. */
export const isPayback = (t: KindOf) => t.kind === "Spend" && (t.amountHome ?? 0) > 0;
/**
 * A Move's `to` says where the money went when that isn't another imported row:
 *  - nothing: a transfer between your own imported accounts (matching finds the other side);
 *  - the row's own account: a currency exchange inside that account;
 *  - another account (savings, investments): money saved, or taken back out of savings;
 *  - "person": money between you and someone (paying back, lending, being paid back).
 */
export const isTransfer = (t: KindOf) => t.kind === "Move" && !t.to;
export const isExchange = (t: KindOf) => t.kind === "Move" && !!t.to && t.to === t.account;
/** Money put into (or taken out of) a savings or investment account. */
export const isSaving = (t: KindOf) => t.kind === "Move" && !!t.to && t.to !== PERSON && t.to !== t.account;
/** Money between you and a person: paying back, lending, being paid back. */
export const isWithPerson = (t: KindOf) => t.kind === "Move" && t.to === PERSON;

/**
 * What the row means for you: amount × share for Spend, Earn and savings, else 0. Rounded to whole cents
 * here, once, so every total that adds rows up adds whole cents. Half a cent goes to the even cent (5.005 →
 * 5.00, 5.015 → 5.02), so a year of 50% rows doesn't drift up or down.
 */
export function myAmount(t: Txn): number {
  if (t.amountHome === null || t.kind === null) return 0;
  if (t.kind === "Move" && !isSaving(t)) return 0;
  const whole = toCents(t.amountHome);
  return fromCents(Math.sign(whole) * halfEven(Math.abs(whole) * t.share));
}

export const monthOf = (date: string) => date.slice(0, 7);

export interface MonthReport {
  month: string; // YYYY-MM
  income: number;
  /** Your share of expenses, minus paybacks (reimbursements). Positive number. */
  spending: number;
  /** Your share of expenses before paybacks. */
  grossSpending: number;
  reimbursements: number;
  /** Net money put into savings/investments (money taken back out is subtracted). */
  saved: number;
  /** income − spending: what was left to save or keep. */
  net: number;
  /** Spending in the categories you keep apart (CategoryTags.apart), part of `spending`. */
  apart: number;
  /** Joint account: total spent, and your 50%. */
  household: { total: number; mine: number };
  /** Your share by category after paybacks (see categoryParts), largest first. Only categories still above 0. */
  byCategory: { category: string; amount: number }[];
  /**
   * The part of `spending` no category shows: money paid back that belongs to no category (no group, and its
   * own category isn't one you spend in), and categories paid back past 0 (left out of byCategory). Usually
   * ≤ 0. Always: the byCategory amounts + outsideCategories = spending, to the cent.
   */
  outsideCategories: number;
  needsReview: number;
}

export interface RecurringCost {
  merchant: string;
  category: string | null;
  /** Average of your share per month it appeared in. */
  monthly: number;
  months: number;
  lastDate: string;
  account: Account | null;
}

export interface Report {
  months: MonthReport[];
  recurring: RecurringCost[];
  categories: string[];
  /** The categories kept apart (CategoryTags.apart): what MonthReport.apart adds up. */
  apart: string[];
}

export interface CategoryPart {
  category: string;
  /** Your share, signed: spending is negative, money paid back is positive. */
  amount: number;
}

/** Nearest whole number; exactly half goes to the even one. */
function halfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

const UNCATEGORISED = "Uncategorised";

/**
 * Which spending category each counted row belongs to, so categories show what things finally cost you.
 * An expense counts in its own category. Money paid back (a Spend row with money in) comes off:
 *  1. the categories of its group's expenses (a trip, a shared bill), split by how much each cost you;
 *  2. else its own category, when that is a category expenses use (a refund marked "Dining & Cafes");
 *  3. else nowhere: it still lowers total spending, just not one category.
 */
export function categoryParts(rows: Txn[]): Map<string, CategoryPart[]> {
  const out = new Map<string, CategoryPart[]>();
  const spendCats = new Set<string>();
  const byGroup = new Map<string, Map<string, number>>();
  for (const t of rows) {
    if (!isExpense(t)) continue;
    const c = t.category ?? UNCATEGORISED;
    const mine = myAmount(t);
    out.set(t.id, [{ category: c, amount: mine }]);
    if (t.category) spendCats.add(t.category);
    if (t.group && mine < 0) {
      const g = byGroup.get(t.group) ?? new Map<string, number>();
      g.set(c, (g.get(c) ?? 0) - mine);
      byGroup.set(t.group, g);
    }
  }
  for (const t of rows) {
    if (!isPayback(t)) continue;
    const mine = myAmount(t);
    if (!mine) continue;
    const g = t.group ? byGroup.get(t.group) : undefined;
    const total = g ? [...g.values()].reduce((a, b) => a + b, 0) : 0;
    if (g && total > 0) {
      // Shared by how much each category cost you, in whole cents that add up to exactly what came back.
      const cats = [...g];
      const got = shareCents(toCents(mine), cats.map(([, v]) => v));
      out.set(t.id, cats.map(([category], i) => ({ category, amount: fromCents(got[i]!) })));
    }
    else if (t.category && spendCats.has(t.category)) out.set(t.id, [{ category: t.category, amount: mine }]);
  }
  return out;
}

function monthReport(month: string, rows: Txn[], parts: Map<string, CategoryPart[]>, apartCats: Set<string>, accounts: AccountDef[]): MonthReport {
  // Everything is added in whole cents (myAmount and category parts are whole cents), so the parts make the totals exactly.
  let income = 0,
    expenses = 0,
    reimb = 0,
    saving = 0,
    apart = 0,
    jointTotal = 0,
    jointMine = 0,
    needsReview = 0;
  const cats = new Map<string, number>();
  for (const t of rows) {
    if (t.needsReview) needsReview++;
    const mine = toCents(myAmount(t));
    for (const p of parts.get(t.id) ?? []) cats.set(p.category, (cats.get(p.category) ?? 0) + toCents(p.amount));
    if (t.kind === "Earn") income += mine;
    else if (isPayback(t)) reimb += mine;
    else if (isSaving(t)) saving += mine;
    else if (isExpense(t)) {
      expenses += mine;
      if (t.category && apartCats.has(t.category)) apart += mine;
      if (isJoint(t.account, accounts) && t.amountHome !== null) {
        jointTotal += toCents(t.amountHome);
        jointMine += mine;
      }
    }
  }
  const spending = -expenses - reimb;
  const byCategory = [...cats]
    .map(([category, amount]) => ({ category, amount: -amount }))
    // A category paid back in full (or paid back in a later month) has nothing left to show.
    .filter((c) => c.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  return {
    month,
    income: fromCents(income),
    spending: fromCents(spending),
    grossSpending: fromCents(-expenses),
    reimbursements: fromCents(reimb),
    saved: fromCents(-saving),
    net: fromCents(income - spending),
    apart: fromCents(-apart),
    household: { total: fromCents(-jointTotal), mine: fromCents(-jointMine) },
    byCategory: byCategory.map((c) => ({ category: c.category, amount: fromCents(c.amount) })),
    outsideCategories: fromCents(spending - byCategory.reduce((a, c) => a + c.amount, 0)),
    needsReview,
  };
}

/** Card payment processors that put their own code before the shop's name: "PTL*Moi Mobiili", "SQ *Cafe". */
const PROCESSOR = /^(ptl|sq|sp|tst|pp|paypal|zettle|izettle|ztl|sumup|stripe|nets|ccv|nayax|klarna|vipps|pay|google|apple)$/;

/**
 * Merchant key: drop card-reference noise so "Spotify P1234" and "Spotify P5678" group together.
 * "X*Y" keeps X ("Amazon*AB12" -> "amazon"), unless X is a payment processor ("PTL*Moi Mobiili" -> "moi mobiili").
 */
export function merchantKey(name: string) {
  const lower = name.toLowerCase();
  const star = lower.indexOf("*");
  let main = lower;
  if (star >= 0) {
    const before = lower.slice(0, star).trim();
    main = PROCESSOR.test(before.replace(/[^a-z]/g, "")) || !before ? lower.slice(star + 1) : before;
  }
  return main
    .split(/\s+/)
    .filter((w) => !/\d/.test(w)) // reference codes like P2A9C1
    .map((w) => w.replace(/[^a-z\u00c0-\u024f\u4e00-\u9fff]+/g, ""))
    .filter((w) => w.length > 1 && !["oy", "ab", "ltd", "inc", "oyj"].includes(w))
    .join(" ");
}

/**
 * Same shop: equal keys, or one key's words start the other's ("moi" and "moi mobiili").
 * Works on keys from merchantKey().
 */
export function sameMerchantKey(a: string, b: string) {
  if (!a || !b) return false;
  if (a === b) return true;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return l.startsWith(`${s} `);
}

/**
 * Groups keys so that "moi" and "moi mobiili" end up together, under the shortest key.
 * Returns key -> group key.
 */
export function merchantGroups(keys: Iterable<string>): Map<string, string> {
  const sorted = [...new Set(keys)].filter(Boolean).sort((a, b) => a.split(" ").length - b.split(" ").length || a.localeCompare(b));
  const out = new Map<string, string>();
  const heads: string[] = [];
  for (const k of sorted) {
    const head = heads.find((h) => sameMerchantKey(h, k));
    if (head) out.set(k, head);
    else {
      heads.push(k);
      out.set(k, k);
    }
  }
  return out;
}

export interface RecurringFound {
  merchant: string;
  name: string;
  /** The bank's own text on the last payment. */
  lastName: string;
  amount: number;
  category: string | null;
  account: Account | null;
  firstDate: string;
  lastDate: string;
  nextDate: string;
  hits: number;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * Payments that come back every month for about the same amount: subscriptions, phone, rent, gym.
 * The one detector behind the Subscriptions page, the Inbox and Trends. At least 3 months, at most one
 * payment a month, a gap of 25 to 35 days, amounts within 10%, and the last one in the past 45 days.
 * Everyday and kept-apart categories (CategoryTags) are skipped, and so are rows that aren't your money (share 0).
 */
export function findRecurring(rows: Txn[], today: string, tags: CategoryTags = NO_TAGS): RecurringFound[] {
  const skip = new Set([...tags.everyday, ...tags.apart]);
  const keyed: [string, Txn][] = [];
  for (const r of rows) {
    if (r.kind !== "Spend" || r.amountHome == null || r.amountHome >= 0 || !r.account || myAmount(r) === 0) continue;
    if (r.category && skip.has(r.category)) continue;
    const key = merchantKey(bankText(r));
    if (key) keyed.push([key, r]);
  }
  const head = merchantGroups(keyed.map(([k]) => k));
  const groups = new Map<string, Txn[]>();
  for (const [k, r] of keyed) (groups.get(head.get(k)!) ?? groups.set(head.get(k)!, []).get(head.get(k)!)!).push(r);
  const out: RecurringFound[] = [];
  for (const [merchant, list] of groups) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const months = new Set(list.map((r) => monthOf(r.date)));
    if (months.size < 3 || list.length > months.size + 1) continue;
    const g = median(list.slice(1).map((r, i) => daysBetween(list[i].date, r.date)));
    if (g < 25 || g > 35) continue;
    const recent = list.slice(-4).map((r) => Math.abs(r.amountHome!));
    const m = median(recent);
    if (recent.some((a) => Math.abs(a - m) > Math.max(0.5, m * 0.1))) continue;
    const last = list[list.length - 1];
    if (daysBetween(last.date, today) > 45) continue;
    out.push({
      merchant,
      name: merchant.replace(/\b\w/g, (c) => c.toUpperCase()),
      lastName: last.name,
      amount: Math.abs(last.amountHome!),
      category: last.category,
      account: last.account,
      firstDate: list[0].date,
      lastDate: last.date,
      nextDate: addMonth(last.date),
      hits: list.length,
    });
  }
  return out.sort((a, b) => b.amount - a.amount);
}

/** Monthly report for every month in the rows, oldest first. */
export function buildReport(rows: Txn[], know: ReportKnow = {}): Report {
  const tags = know.tags ?? NO_TAGS;
  const accounts = know.accounts ?? [];
  const apartCats = new Set(tags.apart);
  const parts = categoryParts(rows);
  const byMonth = new Map<string, Txn[]>();
  for (const t of rows) {
    if (!t.date) continue;
    const m = monthOf(t.date);
    byMonth.set(m, [...(byMonth.get(m) ?? []), t]);
  }
  const months = [...byMonth.keys()].sort().map((m) => monthReport(m, byMonth.get(m)!, parts, apartCats, accounts));
  const categories = [...new Set(rows.map((r) => r.category).filter((c): c is string => !!c))].sort();
  return { months, recurring: findRecurring(rows, rows.reduce((d, r) => (r.date > d ? r.date : d), ""), tags).map((f) => ({ merchant: f.lastName, category: f.category, monthly: f.amount, months: f.hits, lastDate: f.lastDate, account: f.account })), categories, apart: tags.apart };
}
