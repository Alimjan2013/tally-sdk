/**
 * Subscriptions and fixed costs: the payments the judgment engine found coming back every
 * month, with what they really cost you.
 *
 * Every amount here is your net cost: the bank amount × your share (a joint-account bill
 * counts half). Prices (what the shop charged) are kept apart so a price rise shows even
 * when your share changed.
 */
import { DAY, addMonth, daysBefore, daysBetween, r2 } from "./util";
import { bankText, mainPayments, merchantKey, myAmount, NO_TAGS, sameMerchantKey, YEAR_AND_A_MONTH, atLeastHalf, type CategoryTags, type Txn } from "./report";
import { ruleCovers } from "./merchant-rules";

/** A payment that comes back, as tally.recurring.list gives it. */
export interface RecurringLike {
  id: string;
  /** Left out: every month. */
  every?: "month" | "year";
  merchant: string;
  name: string;
  amount: number;
  amountSeen: number | null;
  category: string | null;
  lastDate: string | null;
  nextDate: string | null;
  hits: number;
  status: "suggested" | "active" | "dismissed";
  /** Merchant keys the bank printed it under before. */
  also?: string[];
}

export interface Charge {
  id: string;
  date: string;
  /** What the shop charged (positive EUR). */
  price: number;
  /** Your part of it (positive EUR). */
  mine: number;
  account: string | null;
}

export interface PriceChange {
  date: string;
  from: number;
  to: number;
}

export interface Subscription {
  id: string;
  merchant: string;
  name: string;
  category: string | null;
  /** In a category you marked as fixed costs (rent): listed apart from the subscriptions. */
  fixed: boolean;
  status: "suggested" | "active";
  every: "month" | "year";
  /** Your share of the last charge. */
  charge: number;
  /** What it costs you a month: the charge, or a twelfth of a yearly one. */
  monthly: number;
  /** What it costs you a year. */
  yearly: number;
  /** What you paid in the last 12 months (your share). */
  last12: number;
  /** The shop's price now. */
  price: number;
  /** Your share of the payment (0.5 on the joint account). */
  share: number;
  account: string | null;
  firstDate: string | null;
  lastDate: string | null;
  /** The next charge you can expect, on or after today. Null when it has gone quiet. */
  nextDate: string | null;
  charges: Charge[];
  priceChanges: PriceChange[];
  /** No charge for over 45 days (395 for a yearly one): maybe cancelled, or paid some other way now. */
  quiet: boolean;
  daysSinceLast: number | null;
}

export interface UpcomingCharge {
  date: string;
  id: string;
  name: string;
  amount: number;
  status: "suggested" | "active";
}

export interface SubscriptionSummary {
  asOf: string;
  items: Subscription[];
  /** Everything still charging (not quiet): the two below together. */
  monthlyTotal: number;
  yearlyTotal: number;
  subscriptions: { monthly: number; yearly: number };
  fixedCosts: { monthly: number; yearly: number };
  /** Next 60 days. */
  upcoming: UpcomingCharge[];
  quiet: Subscription[];
  /** Price changes in the last 12 months, newest first. */
  priceChanges: (PriceChange & { id: string; name: string })[];
}

export const QUIET_DAYS = 45;
const quietAfter = { month: QUIET_DAYS, year: YEAR_AND_A_MONTH };
/** How far back a payment's charges are read, in days: 13 months, or the last three of a yearly one. */
export const SEEN_DAYS = { month: 400, year: 1200 };

/** A price differs when it moved more than 10 cents and 3%: less is an exchange rate, or a phone bill with a call on it. */
export const priceMoved = (a: number, b: number) => Math.abs(a - b) > Math.max(0.1, Math.abs(a) * 0.03);
/** A price that never moved by a cent in 3 charges says more: then 1% is a new one (rent). */
const firmPriceMoved = (before: number[], b: number) => before.length === 3 && before.every((p) => p === before[0]) && Math.abs(b - before[0]!) >= before[0]! * 0.01;

/**
 * The rows that are charges of this payment: expenses whose bank text has its merchant key. A shop that also
 * charges small extras (rent and a water bill) counts only the payments near `price` or above; for a yearly payment one extra is enough.
 * A payment of more than 3 times the price, or less than a third, is something else bought there (a phone, at the phone company).
 */
export function chargesOf(rows: Txn[], merchant: string, price?: number, every: "month" | "year" = "month"): Charge[] {
  const main = every === "year" ? atLeastHalf : mainPayments;
  const list = rowsOf(rows, merchant).filter((t) => !price || (-t.amountHome! <= price * 3 && -t.amountHome! >= price / 3));
  return main(list, (t) => -t.amountHome!, price).map((t) => ({ id: t.id, date: t.date, price: r2(-t.amountHome!), mine: r2(-myAmount(t)), account: t.account }));
}
const rowsOf = (rows: Txn[], merchant: string) =>
  rows.filter((t) => t.kind === "Spend" && t.amountHome != null && t.amountHome < 0 && merchantKey(bankText(t)) === merchant).sort((a, b) => a.date.localeCompare(b.date));

/** The name the ledger shows for it ("City Transit", or what you renamed it to), unless that is card noise like "PTL*Phone 123". */
function displayName(r: RecurringLike, rows: Txn[]) {
  const last = rowsOf(rows, r.merchant).at(-1);
  return last && !/[*\d]/.test(last.name) && last.name.trim().length > 1 ? last.name.trim() : r.name;
}

export function priceChangesOf(charges: Charge[]): PriceChange[] {
  const out: PriceChange[] = [];
  for (let i = 1; i < charges.length; i++) {
    const a = charges[i - 1].price;
    const b = charges[i].price;
    if (priceMoved(a, b) || firmPriceMoved(charges.slice(Math.max(0, i - 3), i).map((c) => c.price), b)) out.push({ date: charges[i].date, from: a, to: b });
  }
  return out;
}

/** First expected charge on or after `today`, stepping monthly from the last one. */
export function nextChargeFrom(last: string, today: string, every: "month" | "year" = "month") {
  const [months, late] = every === "year" ? [12, 30] : [1, 7];
  // Counted from the last charge each time: stepping from a day that February cut short would stay on the 28th.
  let n = 1;
  // A charge a few days late is still due, not skipped: keep it until a week has passed (a month, for a yearly one).
  while (daysBetween(addMonth(last, n * months), today) > late) n++;
  return addMonth(last, n * months);
}

/** The charge after the one expected on `d`. */
function nextAfter(last: string, d: string, every: "month" | "year") {
  const months = every === "year" ? 12 : 1;
  let n = 1;
  while (addMonth(last, n * months) <= d) n++;
  return addMonth(last, n * months);
}

export function buildSubscription(r: RecurringLike, all: Txn[], today: string, tags: CategoryTags = NO_TAGS): Subscription | null {
  const every = r.every ?? "month";
  const from = daysBefore(today, SEEN_DAYS[every]);
  const rows = all.filter((t) => t.date >= from);
  // A category kept apart has its own place in every report; it is not a subscription.
  if (r.status === "dismissed" || (r.category && tags.apart.includes(r.category))) return null;
  const charges = chargesOf(rows, r.merchant, r.amount, every);
  const last = charges.at(-1);
  const lastDate = last?.date ?? r.lastDate;
  const price = last?.price ?? r.amount;
  const share = last && last.price > 0 ? r2(last.mine / last.price) : 1;
  const charge = last?.mine ?? r.amount;
  const monthly = every === "year" ? charge / 12 : charge;
  const daysSinceLast = lastDate ? daysBetween(lastDate, today) : null;
  const quiet = daysSinceLast != null && daysSinceLast > quietAfter[every];
  const yearAgo = addMonth(today, -12);
  // As its rows are filed now, so a renamed or changed category shows at once.
  const category = (last && rows.find((t) => t.id === last.id)?.category) || r.category;
  return {
    id: r.id,
    merchant: r.merchant,
    name: displayName(r, rows),
    category,
    fixed: !!category && !!tags.fixed?.includes(category),
    status: r.status,
    every,
    charge: r2(charge),
    monthly: r2(monthly),
    yearly: r2(every === "year" ? charge : monthly * 12),
    last12: r2(charges.filter((c) => c.date > yearAgo && c.date <= today).reduce((s, c) => s + c.mine, 0)),
    price,
    share,
    account: last?.account ?? null,
    firstDate: charges[0]?.date ?? null,
    lastDate,
    nextDate: quiet || !lastDate ? null : nextChargeFrom(lastDate, today, every),
    charges,
    priceChanges: priceChangesOf(charges),
    quiet,
    daysSinceLast,
  };
}

/** Old merchant key -> the one it goes by now, for the payments the bank gave a new name (`also`), through every name it had. */
export function newNames(recurring: Pick<RecurringLike, "merchant" | "status" | "also">[]): Map<string, string> {
  const now = new Map<string, string>();
  for (const r of recurring) if (r.status !== "dismissed") for (const was of r.also ?? []) if (was !== r.merchant) now.set(was, r.merchant);
  for (const was of now.keys()) for (let i = 0; i < now.size && now.has(now.get(was)!); i++) now.set(was, now.get(now.get(was)!)!);
  return now;
}

/**
 * One shop the bank prints two ways ("Fonia" and "Fonia Mobile") is one payment: when one key starts the other and
 * the prices are close, their charges are put together under the one you confirmed, else the one charging last.
 * So is one the bank gave a new name (`also`).
 * A text that only gained words ("Fonia Mobile" while just "Fonia" is known) belongs to that entry, as findRecurring counts it.
 */
export function joined(recurring: RecurringLike[], rows: Txn[]): { list: RecurringLike[]; rows: Txn[] } {
  const live = recurring.filter((r) => r.status !== "dismissed");
  const order = [...live].sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || (b.lastDate ?? "").localeCompare(a.lastDate ?? ""));
  const into = newNames(live);
  const list: RecurringLike[] = [];
  for (const r of order) {
    if (into.has(r.merchant)) continue;
    const same = list.find((x) => (x.every ?? "month") === (r.every ?? "month") && sameMerchantKey(x.merchant, r.merchant) && Math.abs(x.amount - r.amount) <= Math.max(x.amount, r.amount) * 0.25);
    if (same) into.set(r.merchant, same.merchant);
    else list.push(r);
  }
  const known = new Set([...recurring.map((r) => r.merchant), ...into.keys()]);
  for (const t of rows) {
    const key = merchantKey(bankText(t));
    if (known.has(key) || into.has(key)) continue;
    const fits = [...known].filter((m) => ruleCovers(m, key)).sort((a, b) => b.length - a.length)[0];
    into.set(key, fits ? (into.get(fits) ?? fits) : key);
  }
  return { list, rows: rows.map((t) => {
    const key = merchantKey(bankText(t));
    const to = into.get(key) ?? key;
    return to === key ? t : { ...t, bankName: to };
  }) };
}

export function summarizeSubscriptions(recurring: RecurringLike[], rows: Txn[], today: string, days = 60, tags: CategoryTags = NO_TAGS): SubscriptionSummary {
  const j = joined(recurring, rows);
  const items = j.list
    .map((r) => buildSubscription(r, j.rows, today, tags))
    .filter((x): x is Subscription => !!x)
    .sort((a, b) => Number(a.quiet) - Number(b.quiet) || b.monthly - a.monthly);
  const live = items.filter((s) => !s.quiet);
  const horizon = new Date(Date.parse(today) + days * DAY).toISOString().slice(0, 10);
  const upcoming: UpcomingCharge[] = [];
  for (const s of live) {
    for (let d = s.nextDate; d && d <= horizon; d = nextAfter(s.lastDate!, d, s.every)) upcoming.push({ date: d, id: s.id, name: s.name, amount: s.charge, status: s.status });
  }
  upcoming.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const yearAgo = addMonth(today, -12);
  const priceChanges = items
    .flatMap((s) => s.priceChanges.filter((p) => p.date > yearAgo).map((p) => ({ ...p, id: s.id, name: s.name })))
    .sort((a, b) => b.date.localeCompare(a.date));
  const sum = (list: Subscription[]) => ({ monthly: r2(list.reduce((t, s) => t + s.monthly, 0)), yearly: r2(list.reduce((t, s) => t + s.yearly, 0)) });
  const total = sum(live);
  return {
    asOf: today,
    items,
    monthlyTotal: total.monthly,
    yearlyTotal: total.yearly,
    subscriptions: sum(live.filter((s) => !s.fixed)),
    fixedCosts: sum(live.filter((s) => s.fixed)),
    upcoming,
    quiet: items.filter((s) => s.quiet),
    priceChanges,
  };
}
