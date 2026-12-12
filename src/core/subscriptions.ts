/**
 * Subscriptions and fixed costs: the payments the judgment engine found coming back every
 * month (the recurring table), with what they really cost you.
 *
 * Every amount here is your net cost: the bank amount × your share (a joint-account bill
 * counts half). Prices (what the shop charged) are kept apart so a price rise shows even
 * when your share changed.
 */
import { DAY, addMonth, daysBetween, r2 } from "./util";
import { bankText, merchantKey, myAmount, NO_TAGS, type CategoryTags, type Txn } from "./report";

/** A row of the recurring table (see engine.ts listRecurring). */
export interface RecurringLike {
  id: string;
  merchant: string;
  name: string;
  amount: number;
  amountSeen: number | null;
  category: string | null;
  lastDate: string | null;
  nextDate: string | null;
  hits: number;
  status: "suggested" | "active" | "dismissed";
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
  status: "suggested" | "active";
  /** Your monthly cost now (the last charge, your share). */
  monthly: number;
  /** monthly × 12. */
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
  /** No charge for over 45 days: maybe cancelled, or paid some other way now. */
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
  /** Still charging (not quiet). */
  monthlyTotal: number;
  yearlyTotal: number;
  /** Confirmed ones only (status active). */
  confirmedMonthly: number;
  /** Next 60 days. */
  upcoming: UpcomingCharge[];
  quiet: Subscription[];
  /** Price changes in the last 12 months, newest first. */
  priceChanges: (PriceChange & { id: string; name: string })[];
}

export const QUIET_DAYS = 45;


/** A price differs when it moved more than 10 cents and 2%. */
export const priceMoved = (a: number, b: number) => Math.abs(a - b) > Math.max(0.1, Math.abs(a) * 0.02);

/** The rows that are charges of this payment: expenses whose bank text has its merchant key. */
export function chargesOf(rows: Txn[], merchant: string): Charge[] {
  return rowsOf(rows, merchant).map((t) => ({ id: t.id, date: t.date, price: r2(-t.amountEur!), mine: r2(-myAmount(t)), account: t.account }));
}
const rowsOf = (rows: Txn[], merchant: string) =>
  rows.filter((t) => t.kind === "Spend" && t.amountEur != null && t.amountEur < 0 && merchantKey(bankText(t)) === merchant).sort((a, b) => a.date.localeCompare(b.date));

/** The name the ledger shows for it ("HSL", or what you renamed it to), unless that is card noise like "PTL*Moi 123". */
function displayName(r: RecurringLike, rows: Txn[]) {
  const last = rowsOf(rows, r.merchant).at(-1);
  return last && !/[*\d]/.test(last.name) && last.name.trim().length > 1 ? last.name.trim() : r.name;
}

export function priceChangesOf(charges: Charge[]): PriceChange[] {
  const out: PriceChange[] = [];
  for (let i = 1; i < charges.length; i++) {
    const a = charges[i - 1].price;
    const b = charges[i].price;
    if (priceMoved(a, b)) out.push({ date: charges[i].date, from: a, to: b });
  }
  return out;
}

/** First expected charge on or after `today`, stepping monthly from the last one. */
export function nextChargeFrom(last: string, today: string) {
  let d = addMonth(last);
  // A charge a few days late is still due, not skipped: keep it until a week has passed.
  while (daysBetween(d, today) > 7) d = addMonth(d);
  return d;
}

export function buildSubscription(r: RecurringLike, rows: Txn[], today: string, tags: CategoryTags = NO_TAGS): Subscription | null {
  // A category kept apart has its own place in every report; it is not a subscription.
  if (r.status === "dismissed" || (r.category && tags.apart.includes(r.category))) return null;
  const charges = chargesOf(rows, r.merchant);
  const last = charges.at(-1);
  const lastDate = last?.date ?? r.lastDate;
  const price = last?.price ?? r.amount;
  const share = last && last.price > 0 ? r2(last.mine / last.price) : 1;
  const monthly = last?.mine ?? r.amount;
  const daysSinceLast = lastDate ? daysBetween(lastDate, today) : null;
  const quiet = daysSinceLast != null && daysSinceLast > QUIET_DAYS;
  const yearAgo = addMonth(today, -12);
  return {
    id: r.id,
    merchant: r.merchant,
    name: displayName(r, rows),
    category: r.category,
    status: r.status,
    monthly: r2(monthly),
    yearly: r2(monthly * 12),
    last12: r2(charges.filter((c) => c.date > yearAgo && c.date <= today).reduce((s, c) => s + c.mine, 0)),
    price,
    share,
    account: last?.account ?? null,
    firstDate: charges[0]?.date ?? null,
    lastDate,
    nextDate: quiet || !lastDate ? null : nextChargeFrom(lastDate, today),
    charges,
    priceChanges: priceChangesOf(charges),
    quiet,
    daysSinceLast,
  };
}

export function summarizeSubscriptions(recurring: RecurringLike[], rows: Txn[], today: string, days = 60, tags: CategoryTags = NO_TAGS): SubscriptionSummary {
  const items = recurring
    .map((r) => buildSubscription(r, rows, today, tags))
    .filter((x): x is Subscription => !!x)
    .sort((a, b) => Number(a.quiet) - Number(b.quiet) || b.monthly - a.monthly);
  const live = items.filter((s) => !s.quiet);
  const horizon = new Date(Date.parse(today) + days * DAY).toISOString().slice(0, 10);
  const upcoming: UpcomingCharge[] = [];
  for (const s of live) {
    for (let d = s.nextDate; d && d <= horizon; d = addMonth(d)) upcoming.push({ date: d, id: s.id, name: s.name, amount: s.monthly, status: s.status });
  }
  upcoming.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const yearAgo = addMonth(today, -12);
  const priceChanges = items
    .flatMap((s) => s.priceChanges.filter((p) => p.date > yearAgo).map((p) => ({ ...p, id: s.id, name: s.name })))
    .sort((a, b) => b.date.localeCompare(a.date));
  const sum = (list: Subscription[]) => r2(list.reduce((t, s) => t + s.monthly, 0));
  return {
    asOf: today,
    items,
    monthlyTotal: sum(live),
    yearlyTotal: r2(sum(live) * 12),
    confirmedMonthly: sum(live.filter((s) => s.status === "active")),
    upcoming,
    quiet: items.filter((s) => s.quiet),
    priceChanges,
  };
}
