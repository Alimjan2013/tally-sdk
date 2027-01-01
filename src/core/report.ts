import { daysBetween, addMonth, shareCents, toCents, fromCents, halfEven } from "./util";
import { isJoint, type AccountDef } from "./accounts";
import type { About } from "./rule-engine";
import { PERSON, type Account, type Kind } from "./types";

/** A ledger row as the dashboard and table see it. */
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
  /** Trip tag (trips table): the trip this row belongs to, whatever its date. */
  trip?: string | null;
  /** Amount and currency as charged, when the bank kept them (Wise, Revolut foreign accounts). */
  origAmount?: number | null;
  origCurrency?: string | null;
  /** The account of yours on the other side, as the bank gave it: its name, or the end of its number ("…1234"). */
  otherAccount?: string;
  /** How many receipt lines are linked to this row (0 when none). */
  receiptItems?: number;
  /** Money with a person, not a shop (from the rule that decided it at import). */
  about?: About;
  /**
   * What it comes to, when its kind and share alone don't say it (places/counted.ts): what it adds to or takes off your
   * totals, with the bank's sign, and what of it is with other people now (> 0) or came from them (< 0).
   */
  counted?: { amount: number; lent: number };
}

/** The bank's own text for a row: what matching and merchant rules go by, even after a rename. */
export const bankText = (t: { name: string; bankName?: string }) => t.bankName || t.name;

/**
 * The categories tally files into on its own, when you said which (category thing data `answer`):
 *   gift      the Inbox's "Gift" (paid to someone close)          gift-in   "A gift to me"
 *   refund    "A refund from a shop"                               payback   the joint account paying one of you back
 *   move      money moved between your own places                  other-spend  spending no merchant category fits
 * Without one, tally leaves the category for you to pick.
 */
export type CategoryAnswer = "gift" | "gift-in" | "refund" | "payback" | "move" | "other-spend";
/**
 * What you told tally about your categories (category things' data):
 * `apart` ones get their own line in every report (e.g. what a summer house costs) and are never subscriptions;
 * `everyday` ones (e.g. groceries) are never taken for subscriptions either;
 * `fixed` ones (e.g. rent) come back every month too, but are listed as fixed costs, not as subscriptions.
 */
export interface CategoryTags {
  apart: string[];
  everyday: string[];
  fixed?: string[];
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
  return { apart: cats.filter((t) => t.data.apart).map((t) => t.name).sort(), everyday: cats.filter((t) => t.data.everyday).map((t) => t.name).sort(), fixed: cats.filter((t) => t.data.fixed).map((t) => t.name).sort(), answers };
};

type KindOf = Pick<Txn, "kind" | "amountHome"> & { account?: Account | null; to?: string | null };
/** Money spent: a Spend row with money out. */
export const isExpense = (t: KindOf) => t.kind === "Spend" && (t.amountHome ?? 0) <= 0;
/** Money back: a refund, or someone paying you back. A Spend row with money in. */
export const isPayback = (t: KindOf) => t.kind === "Spend" && (t.amountHome ?? 0) > 0;
/** Money that is still yours or with a person: never spending or income. */
export const isMove = (t: KindOf) => t.kind === "Move";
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
 * Money in nobody has decided on yet (a Spend row with money in, still needing review): a refund, a salary, a gift?
 * It counts in no total until it is answered; MonthReport.waiting shows it on its own.
 */
export const isWaiting = (t: KindOf & Pick<Txn, "needsReview">) => isPayback(t) && t.needsReview;

/**
 * What the row means for you: amount × share for Spend, Earn and savings, else 0. Rounded to whole cents
 * here, once, so every total that adds rows up adds whole cents. Half a cent goes to the even cent (5.005 →
 * 5.00, 5.015 → 5.02), so a year of 50% rows doesn't drift up or down.
 */
export function myAmount(t: Txn): number {
  if (t.amountHome === null || t.kind === null) return 0;
  if (t.counted) return t.counted.amount;
  if (t.kind === "Move" && !isSaving(t)) return 0;
  if (isWaiting(t)) return 0;
  return myPart(t.amountHome, t.share);
}
/** Your share of an amount, to the cent. */
export function myPart(amount: number, share: number): number {
  const whole = toCents(amount);
  return fromCents(Math.sign(whole) * halfEven(Math.abs(whole) * share));
}

/**
 * What a row laid out for other people, in cents (> 0 left your pocket, < 0 came back): the others' part of a
 * cost you paid from an account of your own, or money between you and a person. A joint account's other half
 * is its other owner's money, never yours laid out.
 */
export function laidOutCents(t: Txn, accounts: AccountDef[] = []): number {
  if (t.counted) return toCents(t.counted.lent);
  if (t.amountHome === null || isJoint(t.account, accounts) || isWaiting(t)) return 0;
  if (isWithPerson(t)) return -toCents(t.amountHome) + 0;
  if (t.kind !== "Spend" || !t.account || t.share >= 1) return 0;
  return toCents(myAmount(t)) - toCents(t.amountHome) + 0;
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
  /** Money in that waits for your answer: in no other number here. */
  waiting: number;
  /**
   * Money that left your own accounts for other people, minus what came back: their part of costs you paid,
   * and money lent to or repaid by a person. Not your cost, so it is in no other total. Negative: more came back.
   */
  laidOut: number;
  /**
   * income − spending: what the month left you, to save, lay out for others or leave in your accounts. Below 0: it cost
   * more than it brought in, wherever the money came from. The one "kept" every screen and export uses.
   */
  kept: number;
  /** Spending in the categories you keep apart (CategoryTags.apart) after paybacks, part of `spending`. Below 0 when more came back than went out. */
  apart: number;
  /** Joint account: total spent, and your 50%. */
  household: { total: number; mine: number };
  /** Your share by category after paybacks (see categoryParts), largest first. Only categories still above 0. */
  byCategory: { category: string; amount: number }[];
  /**
   * The part of `spending` no category shows: money paid back that belongs to no category (no event, and its
   * own category isn't one you spend in), and categories paid back past 0 (left out of byCategory). Usually
   * ≤ 0. Always: the byCategory amounts + outsideCategories = spending, to the cent.
   */
  outsideCategories: number;
  /** The categories paid back past 0, amounts below 0. With byCategory they are every category's part of `spending`; a report saved before this existed has none. */
  belowZero?: { category: string; amount: number }[];
  needsReview: number;
}

export interface Report {
  months: MonthReport[];
  categories: string[];
  /** The categories kept apart (CategoryTags.apart): what MonthReport.apart adds up. */
  apart: string[];
}

export interface CategoryPart {
  category: string;
  /** Your share, signed: spending is negative, money paid back is positive. */
  amount: number;
}

const UNCATEGORISED = "Uncategorised";

/**
 * Which spending category each counted row belongs to, so categories show what things finally cost you.
 * An expense counts in its own category. Money paid back (a Spend row with money in) comes off:
 *  1. its own category, when that is a category expenses use (a refund marked "Restaurants");
 *  2. else the categories of its event's expenses (a trip, a shared bill), split by how much each cost you;
 *  3. else nowhere: it still lowers total spending, just not one category.
 */
export function categoryParts(rows: Txn[]): Map<string, CategoryPart[]> {
  const out = new Map<string, CategoryPart[]>();
  const spendCats = new Set<string>();
  const byEvent = new Map<string, Map<string, number>>();
  for (const t of rows) {
    if (!isExpense(t)) continue;
    const c = t.category ?? UNCATEGORISED;
    const mine = myAmount(t);
    out.set(t.id, [{ category: c, amount: mine }]);
    if (t.category) spendCats.add(t.category);
    if (t.trip && mine < 0) {
      const g = byEvent.get(t.trip) ?? new Map<string, number>();
      g.set(c, (g.get(c) ?? 0) - mine);
      byEvent.set(t.trip, g);
    }
  }
  for (const t of rows) {
    if (!isPayback(t)) continue;
    const mine = myAmount(t);
    if (!mine) continue;
    if (t.category && spendCats.has(t.category)) {
      out.set(t.id, [{ category: t.category, amount: mine }]);
      continue;
    }
    const g = t.trip ? byEvent.get(t.trip) : undefined;
    const total = g ? [...g.values()].reduce((a, b) => a + b, 0) : 0;
    if (g && total > 0) {
      // Shared by how much each category cost you, in whole cents that add up to exactly what came back.
      const cats = [...g];
      const got = shareCents(toCents(mine), cats.map(([, v]) => v));
      out.set(t.id, cats.map(([category], i) => ({ category, amount: fromCents(got[i]!) })));
    }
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
    laidOut = 0,
    jointTotal = 0,
    jointMine = 0,
    waiting = 0,
    needsReview = 0;
  const cats = new Map<string, number>();
  for (const t of rows) {
    if (t.needsReview) needsReview++;
    const mine = toCents(myAmount(t));
    if (isWaiting(t)) waiting += toCents(t.amountHome!);
    for (const p of parts.get(t.id) ?? []) {
      cats.set(p.category, (cats.get(p.category) ?? 0) + toCents(p.amount));
      if (apartCats.has(p.category)) apart += toCents(p.amount);
    }
    laidOut += laidOutCents(t, accounts);
    if (t.kind === "Earn") income += mine;
    else if (isPayback(t)) reimb += mine;
    else if (isSaving(t)) saving += mine;
    else if (isExpense(t)) {
      expenses += mine;
      if (isJoint(t.account, accounts) && t.amountHome !== null && mine <= 0) {
        jointTotal += toCents(t.amountHome);
        jointMine += mine;
      }
    }
  }
  const spending = -expenses - reimb;
  const costs = [...cats].map(([category, amount]) => ({ category, amount: -amount }));
  const byCategory = costs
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
    waiting: fromCents(waiting),
    laidOut: fromCents(laidOut),
    kept: fromCents(income - spending),
    apart: fromCents(-apart),
    household: { total: fromCents(-jointTotal), mine: fromCents(-jointMine) },
    byCategory: byCategory.map((c) => ({ category: c.category, amount: fromCents(c.amount) })),
    belowZero: costs.filter((c) => c.amount < 0).map((c) => ({ category: c.category, amount: fromCents(c.amount) })),
    outsideCategories: fromCents(spending - byCategory.reduce((a, c) => a + c.amount, 0)),
    needsReview,
  };
}

/** Card payment processors that put their own code before the shop's name: "PTL*Telco Mobile", "SQ *Cafe". */
const PROCESSOR = /^(ptl|sq|sp|tst|pp|paypal|zettle|izettle|ztl|sumup|stripe|nets|ccv|nayax|klarna|vipps|mobpay|mobilepay|pay|google|apple)$/;
export const isProcessor = (key: string) => PROCESSOR.test(key.replace(/ /g, ""));

/**
 * Words that name a separate business under a company's name: "Uber Eats" is meals, "Uber" is rides; so are
 * "Bolt Food" and "Wolt Market". They count only right after a one-word name, so "Whole Foods Market" stays one shop.
 */
const BUSINESS = /^(eats|food|market)$/;

/** Whether `key` is a separate business of the company `name` ("uber eats" of "uber"), so not the same shop. */
const otherBusiness = (name: string, key: string) => !name.includes(" ") && key.startsWith(`${name} `) && BUSINESS.test(key.split(" ")[1]!);

/**
 * Merchant key: drop card-reference noise so "Spotify P1234" and "Spotify P5678" group together.
 * "X*Y" keeps X ("Amazon*AB12" -> "amazon"), with Y's first word when it names a separate business
 * ("Uber *eats Help.uber.com" -> "uber eats"), unless X is a payment processor ("PTL*Telco Mobile" -> "telco mobile").
 */
export function merchantKey(name: string) {
  // The same payee as a transfer ("To Kodit Oy") and as a card or invoice payment ("Kodit Oy").
  const lower = name.toLowerCase().replace(/^\s*(?:(?:transfer|payment)\s+)?to\s+(?=\S)/, "");
  const star = lower.indexOf("*");
  let main = lower;
  if (star >= 0) {
    const before = lower.slice(0, star).trim();
    const after = lower.slice(star + 1).trim();
    const first = after.split(/\s+/)[0]!;
    if (PROCESSOR.test(before.replace(/[^a-z]/g, "")) || !before) main = after;
    else main = BUSINESS.test(first) ? `${before} ${first}` : before;
  }
  return main
    .split(/\s+/)
    .map((w) => w.replace(/^(\p{L}{2,})#\S*\d\S*$/u, "$1")) // an order number glued to the name: "Domainshop#4711"
    .filter((w) => !/\d/.test(w)) // reference codes like P2A9C1
    .map((w) => w.replace(/[^\p{L}\p{M}]+/gu, ""))
    .filter((w) => w.length > 1 && !["oy", "ab", "ltd", "inc", "oyj"].includes(w))
    .join(" ");
}

/**
 * Same shop: equal keys, or one key's words start the other's ("telco" and "telco mobile"), but not a company and
 * its separate business ("uber" and "uber eats").
 * Works on keys from merchantKey().
 */
export function sameMerchantKey(a: string, b: string) {
  if (!a || !b) return false;
  if (a === b) return true;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return l.startsWith(`${s} `) && !otherBusiness(s, l);
}

/**
 * Groups keys so that "telco" and "telco mobile" end up together, under the shortest key.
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

/** A payment app's line to a person: "Mob.pay*Maija Virtanen", never "MobilePay*Kiosk Oy" or a one-word shop. */
export function paidToPerson(text: string): boolean {
  const to = text.match(/^\s*(?:mob\.?\s?pay|mobilepay|vipps|swish)\s*\*\s*(.+)$/i)?.[1]?.trim();
  if (!to || !/^[\p{L}][\p{L}' .-]+$/u.test(to)) return false;
  const words = to.split(/\s+/);
  return words.length >= 2 && words.length <= 4 && !words.some((w) => NOT_A_PERSON.test(w));
}
const NOT_A_PERSON = /^(oy|oyj|ab|ry|ky|tmi|ltd|inc|gmbh|as|aps|cafe|kahvila|ravintola|restaurant|bar|kiosk|kioski|market|shop|store|kauppa|liikenne|mobile|parking|parkki|taxi|taksi|hotel|hotelli|club|gym)\.?$/i;

/**
 * The main payment of a shop that also charges small extras (rent beside a water bill): those of at least half
 * of `price`. With at most one payment a month, all of them.
 */
export function mainPayments<T extends { date: string }>(list: T[], amountOf: (t: T) => number, price = Math.max(0, ...list.map(amountOf))): T[] {
  if (list.length <= new Set(list.map((t) => monthOf(t.date))).size + 1) return list;
  return atLeastHalf(list, amountOf, price);
}

/** Those of at least half of `price`, the highest one if left out. */
export const atLeastHalf = <T>(list: T[], amountOf: (t: T) => number, price = Math.max(0, ...list.map(amountOf))): T[] => list.filter((t) => amountOf(t) >= price / 2);

export interface RecurringFound {
  every: "month" | "year";
  merchant: string;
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

/** About the same amount each time. */
const steady = (amounts: number[]) => {
  const m = median(amounts);
  return amounts.every((a) => Math.abs(a - m) <= Math.max(0.5, m * 0.1));
};

/** The same price, give or take an exchange rate: much closer than `steady`, which a shop with similar bills passes too. */
const samePrice = (amounts: number[]) => {
  const m = median(amounts);
  return amounts.every((a) => Math.abs(a - m) <= Math.max(0.1, m * 0.03));
};

/** From one monthly charge to the next. */
const monthApart = (g: number) => g >= 25 && g <= 36;

/**
 * The payments at the last price, when it is one fixed price paid at least 3 times, every time a month apart, and at
 * least as often as anything else there: the plan at a shop where you once bought a phone or paid a first bill twice as high.
 */
function onePlan(list: Txn[]): Txn[] | null {
  const price = Math.abs(list.at(-1)!.amountHome!);
  const plan = list.filter((r) => samePrice([price, Math.abs(r.amountHome!)]));
  return plan.length >= 3 && plan.length * 2 >= list.length && gapsOf(plan).every(monthApart) ? plan : null;
}

/**
 * One new price, less than twice or half the old one, right after 3 payments at the old one. For a payment not
 * `known` yet it has to come twice: a single odd bill at a shop with fixed prices looks the same.
 */
function newPrice(amounts: number[], known: boolean) {
  let at = amounts.length - 1;
  while (at > 0 && samePrice(amounts.slice(at - 1))) at--;
  if (at < 3 || (!known && amounts.length - at < 2)) return false;
  const old = amounts.slice(at - 3, at);
  const ratio = amounts.at(-1)! / median(old);
  return samePrice(old) && ratio < 2 && ratio > 0.5;
}

/**
 * Payments that come back every month for about the same amount: subscriptions, phone, rent, gym.
 * The one detector behind the Subscriptions page, the Inbox and Trends. At least 3 months, at most one
 * main payment a month (mainPayments leaves small extras out), a gap of 25 to 35 days, amounts within 10% (or one new price
 * after at least 3 at the old one: newPrice; `known` are the merchants found before), and the last one in the past 45 days.
 * One fixed price a month among a few other payments there counts too (onePlan).
 * Everyday and kept-apart categories (CategoryTags) are skipped, and so are rows that aren't your money (share 0).
 */
export function findRecurring(rows: Txn[], today: string, tags: CategoryTags = NO_TAGS, known: ReadonlySet<string> = new Set()): RecurringFound[] {
  const out: RecurringFound[] = [];
  for (const [merchant, paid] of costsByMerchant(rows, tags)) {
    const main = mainPayments(paid, (r) => Math.abs(r.amountHome!));
    const list = everyMonth(main, known.has(merchant)) ? main : onePlan(paid);
    if (!list || daysBetween(list.at(-1)!.date, today) > 45) continue;
    out.push(foundOf(merchant, list, "month"));
  }
  return out.sort((a, b) => b.amount - a.amount);
}

function everyMonth(list: Txn[], known: boolean) {
  const months = new Set(list.map((r) => monthOf(r.date)));
  if (months.size < 3 || list.length > months.size + 1) return false;
  const g = median(gapsOf(list));
  if (g < 25 || g > 35) return false;
  const amounts = list.map((r) => Math.abs(r.amountHome!));
  return steady(amounts.slice(-4)) || newPrice(amounts, known);
}

/** A monthly payment the bank seems to print under a new name now. */
export interface Renamed extends RecurringFound {
  /** The merchant key it had before, and the bank's text then. */
  was: string;
  wasName: string;
}

/**
 * A monthly payment that goes on under another name ("Claude", then "Anthropic* Claude Sub"): the new name's first
 * charge comes a month after the last one at the old name, at the same price and in the same category, and the old name
 * charges nothing after it. Together at least 3 charges. Only a guess, so it is asked, and not made at all when two old names fit.
 * `skip` are the merchants to leave alone.
 */
export function findRenamed(rows: Txn[], today: string, tags: CategoryTags = NO_TAGS, skip: ReadonlySet<string> = new Set()): Renamed[] {
  const all = [...costsByMerchant(rows, tags)];
  const out: Renamed[] = [];
  for (const [merchant, list] of all) {
    const first = list[0]!;
    if (skip.has(merchant) || list.length > 2 || !first.category || daysBetween(list.at(-1)!.date, today) > 45) continue;
    const price = Math.abs(first.amountHome!);
    const fits = all.flatMap(([was, old]) => {
      if (was === merchant || old.at(-1)!.date >= first.date) return [];
      const before = old.filter((r) => r.category === first.category && samePrice([price, Math.abs(r.amountHome!)]));
      const both = [...before.slice(-3), ...list];
      return before.length && both.length >= 3 && before.at(-1) === old.at(-1) && samePrice(both.map((r) => Math.abs(r.amountHome!))) && gapsOf(both).every(monthApart) ? [{ was, old: before }] : [];
    });
    if (fits.length !== 1) continue;
    const { was, old } = fits[0]!;
    out.push({ ...foundOf(merchant, [...old, ...list], "month"), was, wasName: bankText(old.at(-1)!) });
  }
  return out;
}

/** How late a yearly payment may be before it counts as stopped, in days since the last one. */
export const YEAR_AND_A_MONTH = 395;

/**
 * Payments that come once a year: a domain, an insurance, a yearly plan. Everything paid to that merchant must be
 * about a year apart (350 to 380 days). Seen only twice, the amounts have to be within 10%: a second visit to a
 * hotel a year later is no subscription. From the third on, or when it was found before, a price may change up to double or half.
 */
export function findYearly(rows: Txn[], today: string, tags: CategoryTags = NO_TAGS, known: ReadonlySet<string> = new Set()): RecurringFound[] {
  const out: RecurringFound[] = [];
  for (const [merchant, paid] of costsByMerchant(rows, tags)) {
    // Once found, a small extra bought there in between doesn't end it.
    const list = known.has(merchant) ? atLeastHalf(paid, (r) => Math.abs(r.amountHome!)) : paid;
    if (list.length < 2 || gapsOf(list).some((g) => g < 350 || g > 380)) continue;
    const amounts = list.map((r) => Math.abs(r.amountHome!));
    const alike = list.length > 2 || known.has(merchant) ? amounts.every((a, i) => !i || (a < amounts[i - 1]! * 2 && a > amounts[i - 1]! / 2)) : Math.abs(amounts[1]! - amounts[0]!) <= amounts[0]! * 0.1;
    if (!alike || daysBetween(list.at(-1)!.date, today) > YEAR_AND_A_MONTH) continue;
    out.push(foundOf(merchant, list, "year"));
  }
  return out.sort((a, b) => b.amount - a.amount);
}

const gapsOf = (list: Txn[]) => list.slice(1).map((r, i) => daysBetween(list[i]!.date, r.date));

function foundOf(merchant: string, list: Txn[], every: RecurringFound["every"]): RecurringFound {
  const last = list.at(-1)!;
  return {
    every,
    merchant,
    lastName: bankText(last),
    amount: Math.abs(last.amountHome!),
    category: last.category,
    account: last.account,
    firstDate: list[0]!.date,
    lastDate: last.date,
    nextDate: addMonth(last.date, every === "year" ? 12 : 1),
    hits: list.length,
  };
}

/** What you paid each merchant, oldest first, without the categories that are never a subscription and rows that aren't your money. */
function costsByMerchant(rows: Txn[], tags: CategoryTags): Map<string, Txn[]> {
  const skip = new Set([...tags.everyday, ...tags.apart]);
  const keyed: [string, Txn][] = [];
  for (const r of rows) {
    if (r.kind !== "Spend" || r.amountHome == null || r.amountHome >= 0 || !r.account || myAmount(r) >= 0) continue;
    if (r.category && skip.has(r.category)) continue;
    const key = merchantKey(bankText(r));
    if (key) keyed.push([key, r]);
  }
  const head = merchantGroups(keyed.map(([k]) => k));
  const groups = new Map<string, Txn[]>();
  for (const [k, r] of keyed) (groups.get(head.get(k)!) ?? groups.set(head.get(k)!, []).get(head.get(k)!)!).push(r);
  for (const list of groups.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  return groups;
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
  return { months, categories, apart: tags.apart };
}
