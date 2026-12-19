/**
 * The monthly report (made on the 1st for the month before, saved in monthly_reports) and the
 * month-end forecast on the Overview.
 *
 * Every number is your net cost: bank amount × your share, minus what was paid back to you.
 */
import { DEFAULT_CURRENCY, formatMoney } from "./currency";
import { r2 } from "./util";
import { bankText, buildReport, isExpense, merchantKey, myAmount, NO_TAGS, type MonthReport, type ReportKnow, type Txn } from "./report";
import type { Subscription } from "./subscriptions";

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export const daysInMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
export const monthEnd = (month: string) => `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
export function addMonths(month: string, n: number) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** Up to `n` months before `month` that have rows (the "usual" to compare with). */
export function usualMonths(months: MonthReport[], month: string, n = 3) {
  return months.filter((m) => m.month < month).slice(-n);
}

// ---------- Month-end forecast ----------

export interface Forecast {
  month: string;
  soFar: number;
  /** Subscriptions and fixed costs still to come this month. */
  fixedLeft: number;
  fixedLeftItems: { name: string; date: string; amount: number }[];
  /** Everyday spending still to come, at a pace between your usual and this month's. */
  variableLeft: number;
  forecast: number;
  usual: number | null;
  daysLeft: number;
}

/**
 * Where spending is heading by the end of `month`: spent so far, plus the subscriptions not
 * charged yet, plus everyday spending for the days left. The everyday pace starts at your usual
 * and moves toward this month's own pace as the month goes on.
 */
export function forecastMonth(rows: Txn[], months: MonthReport[], subs: Subscription[], month: string, today: string): Forecast | null {
  if (today.slice(0, 7) !== month) return null;
  const dim = daysInMonth(month);
  const day = Number(today.slice(8, 10));
  const daysLeft = dim - day;
  const cur = months.find((m) => m.month === month);
  const soFar = cur?.spending ?? 0;
  const live = subs.filter((s) => !s.quiet);
  const chargedThisMonth = (s: Subscription) => s.charges.some((c) => c.date.startsWith(month));
  const fixedLeftItems = live
    .filter((s) => s.nextDate && s.nextDate.startsWith(month) && !chargedThisMonth(s))
    .map((s) => ({ name: s.name, date: s.nextDate!, amount: s.monthly }));
  const fixedLeft = fixedLeftItems.reduce((t, x) => t + x.amount, 0);
  const subsInMonth = (m: string) => live.reduce((t, s) => t + s.charges.filter((c) => c.date.startsWith(m)).reduce((a, c) => a + c.mine, 0), 0);

  const prev = usualMonths(months, month);
  const usual = prev.length ? avg(prev.map((m) => m.spending)) : null;
  const usualVariable = prev.length ? Math.max(0, avg(prev.map((m) => m.spending - subsInMonth(m.month)))) : null;
  const nowVariable = Math.max(0, soFar - subsInMonth(month));
  const f = day / dim;
  const nowPace = nowVariable / Math.max(day, 1);
  const pace = usualVariable == null ? nowPace : f * nowPace + (1 - f) * (usualVariable / dim);
  const variableLeft = pace * daysLeft;
  return {
    month,
    soFar: r2(soFar),
    fixedLeft: r2(fixedLeft),
    fixedLeftItems,
    variableLeft: r2(variableLeft),
    forecast: r2(soFar + fixedLeft + variableLeft),
    usual: usual == null ? null : r2(usual),
    daysLeft,
  };
}

// ---------- Monthly report ----------

export interface ReportLine {
  name: string;
  amount: number;
}

export interface MonthlyReport {
  month: string;
  generatedAt: string;
  /** False while the month is still running (a live preview, not the saved report). */
  complete: boolean;
  totals: {
    income: number;
    spending: number;
    grossSpending: number;
    reimbursements: number;
    saved: number;
    net: number;
    /** Spending in the categories you keep apart (see `apart`). */
    apart: number;
    /** Part of income you kept, 0–1. Null without income. */
    keptRate: number | null;
  };
  /** Average of up to 3 months before. Null when there are none. */
  usual: { months: number; income: number; spending: number; saved: number; net: number; apart: number } | null;
  categories: { category: string; amount: number; usual: number | null; change: number | null }[];
  /** Where you paid most (category of the latest payment there). */
  merchants: (ReportLine & { count: number; category?: string | null })[];
  biggest: (ReportLine & { id: string; date: string; category: string | null })[];
  household: { total: number; mine: number };
  /** The categories you keep apart (CategoryTags.apart), as one line. Null when you keep none apart. */
  apart: { label: string; total: number; count: number; usual: number | null; yearToDate: number } | null;
  subscriptions: {
    /** What subscriptions cost you this month (charged, your share). */
    charged: number;
    monthly: number;
    yearly: number;
    count: number;
    started: { name: string; date: string; amount: number }[];
    priceChanges: { name: string; date: string; from: number; to: number }[];
    stopped: { name: string; lastDate: string; amount: number }[];
  };
  netWorth: { start: number; end: number; change: number } | null;
  /** A few sentences that tell the month. */
  story: string[];
}

export interface ReportInput {
  month: string;
  /** Rows of the month and at least the 3 months before (and January, for year to date). */
  rows: Txn[];
  subscriptions: Subscription[];
  /** Net worth at the end of the month before and at the end of this month. */
  netWorth?: { start: number; end: number } | null;
  now?: Date;
  /** Your category tags and accounts (a `Know`). */
  know?: ReportKnow;
}


export function buildMonthlyReport({ month, rows, subscriptions, netWorth, now = new Date(), know = {} }: ReportInput): MonthlyReport {
  const tags = know.tags ?? NO_TAGS;
  const report = buildReport(rows, know);
  const apartLabel = tags.apart.join(" & ");
  const m: MonthReport =
    report.months.find((x) => x.month === month) ??
    ({ month, income: 0, spending: 0, grossSpending: 0, reimbursements: 0, saved: 0, net: 0, apart: 0, household: { total: 0, mine: 0 }, byCategory: [], outsideCategories: 0, needsReview: 0 } as MonthReport);
  const prev = usualMonths(report.months, month);
  const usual = prev.length
    ? {
        months: prev.length,
        income: r2(avg(prev.map((p) => p.income))),
        spending: r2(avg(prev.map((p) => p.spending))),
        saved: r2(avg(prev.map((p) => p.saved))),
        net: r2(avg(prev.map((p) => p.net))),
        apart: r2(avg(prev.map((p) => p.apart))),
      }
    : null;
  const catUsual = (c: string) => (prev.length ? r2(avg(prev.map((p) => p.byCategory.find((x) => x.category === c)?.amount ?? 0))) : null);
  const cats = new Set([...m.byCategory.map((c) => c.category), ...prev.flatMap((p) => p.byCategory.map((c) => c.category))]);
  const categories = [...cats]
    .map((category) => {
      const amount = m.byCategory.find((c) => c.category === category)?.amount ?? 0;
      const u = catUsual(category);
      return { category, amount, usual: u, change: u == null ? null : r2(amount - u) };
    })
    .filter((c) => c.amount > 0 || (c.usual ?? 0) >= 5)
    .sort((a, b) => b.amount - a.amount);

  const inMonth = rows.filter((t) => t.date.startsWith(month));
  const spent = inMonth.filter((t) => t.kind === "Spend" && myAmount(t) < 0);
  const byMerchant = new Map<string, { name: string; amount: number; count: number; last: string; category: string | null }>();
  for (const t of spent) {
    const k = merchantKey(bankText(t)) || t.name.toLowerCase();
    const e = byMerchant.get(k) ?? { name: t.name, amount: 0, count: 0, last: "", category: null };
    e.amount -= myAmount(t);
    e.count++;
    if (t.date >= e.last) {
      e.last = t.date;
      e.name = t.name;
      e.category = t.category;
    }
    byMerchant.set(k, e);
  }
  const merchants = [...byMerchant.values()]
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 8)
    .map((e) => ({ name: e.name, amount: r2(e.amount), count: e.count, category: e.category }));
  const biggest = [...spent]
    .sort((a, b) => myAmount(a) - myAmount(b))
    .slice(0, 5)
    .map((t) => ({ id: t.id, date: t.date, name: t.name, amount: r2(-myAmount(t)), category: t.category }));

  const sends = inMonth.filter((t) => isExpense(t) && !!t.category && tags.apart.includes(t.category));
  const ytd = report.months.filter((x) => x.month.slice(0, 4) === month.slice(0, 4) && x.month <= month).reduce((s, x) => s + x.apart, 0);

  const live = subscriptions.filter((s) => !s.quiet);
  const charged = subscriptions.reduce((t, s) => t + s.charges.filter((c) => c.date.startsWith(month)).reduce((a, c) => a + c.mine, 0), 0);
  const started = subscriptions.filter((s) => s.firstDate?.startsWith(month)).map((s) => ({ name: s.name, date: s.firstDate!, amount: s.monthly }));
  const priceChanges = subscriptions.flatMap((s) => s.priceChanges.filter((p) => p.date.startsWith(month)).map((p) => ({ name: s.name, ...p })));
  const before = addMonths(month, -2);
  const stopped = subscriptions
    .filter((s) => s.quiet && s.lastDate && s.lastDate.slice(0, 7) >= before && s.lastDate.slice(0, 7) < month)
    .map((s) => ({ name: s.name, lastDate: s.lastDate!, amount: s.monthly }));

  const totals = {
    income: m.income,
    spending: m.spending,
    grossSpending: m.grossSpending,
    reimbursements: m.reimbursements,
    saved: m.saved,
    net: m.net,
    apart: m.apart,
    keptRate: m.income > 0 ? r2(m.net / m.income) : null,
  };
  const nw = netWorth ? { start: r2(netWorth.start), end: r2(netWorth.end), change: r2(netWorth.end - netWorth.start) } : null;
  const subs = {
    charged: r2(charged),
    monthly: r2(live.reduce((t, s) => t + s.monthly, 0)),
    yearly: r2(live.reduce((t, s) => t + s.monthly, 0) * 12),
    count: live.length,
    started,
    priceChanges,
    stopped,
  };
  const complete = now.toISOString().slice(0, 10) > monthEnd(month);
  return {
    month,
    generatedAt: now.toISOString(),
    complete,
    totals,
    usual,
    categories,
    merchants,
    biggest,
    household: m.household,
    apart: apartLabel ? { label: apartLabel, total: m.apart, count: sends.length, usual: usual?.apart ?? null, yearToDate: r2(ytd) } : null,
    subscriptions: subs,
    netWorth: nw,
    story: story(totals, usual, categories, subs, apartLabel ? { label: apartLabel, total: m.apart } : null, nw, complete, know.currency ?? DEFAULT_CURRENCY),
  };
}

function story(
  t: MonthlyReport["totals"],
  usual: MonthlyReport["usual"],
  categories: MonthlyReport["categories"],
  subs: MonthlyReport["subscriptions"],
  apart: { label: string; total: number } | null,
  nw: MonthlyReport["netWorth"],
  complete: boolean,
  currency: string,
): string[] {
  // Whole units in the story ("€1,234"), cents for prices ("€9.99").
  const eur = (n: number) => formatMoney(Math.abs(n), currency, 0);
  const price = (n: number) => formatMoney(n, currency);
  const out: string[] = [];
  const so = complete ? "" : " so far";
  // A month still running isn't compared with whole months: it would always look "below usual".
  if (complete && usual && usual.spending > 0) {
    const d = t.spending - usual.spending;
    const pct = Math.round((Math.abs(d) / usual.spending) * 100);
    out.push(
      Math.abs(d) < 10
        ? `You spent ${eur(t.spending)}${so}, about your usual.`
        : `You spent ${eur(t.spending)}${so}, ${eur(d)} ${d > 0 ? "more" : "less"} than your usual ${eur(usual.spending)} (${pct}%).`,
    );
  } else out.push(`You spent ${eur(t.spending)}${so}.`);
  if (t.income > 0) out.push(`You kept ${t.net < 0 ? "−" : ""}${eur(t.net)} of ${eur(t.income)} income${t.keptRate != null && t.net > 0 ? ` (${Math.round(t.keptRate * 100)}%)` : ""}${t.saved > 0 ? `, and put ${eur(t.saved)} into savings` : ""}.`);
  if (t.reimbursements > 0) out.push(`Friends and others paid you back ${eur(t.reimbursements)}; that is already taken off your spending.`);
  const moved = !complete ? undefined : categories.filter((c) => c.change != null && Math.abs(c.change) >= 30).sort((a, b) => Math.abs(b.change!) - Math.abs(a.change!))[0];
  if (moved && moved.change != null)
    out.push(`${moved.category} was ${eur(moved.change)} ${moved.change > 0 ? "above" : "below"} usual (${eur(moved.amount)} against ${eur(moved.usual ?? 0)}).`);
  for (const p of subs.priceChanges) out.push(`${p.name} changed its price from ${price(p.from)} to ${price(p.to)}.`);
  for (const s of subs.started) out.push(`New monthly payment: ${s.name}, ${price(s.amount)}.`);
  for (const s of subs.stopped) out.push(`${s.name} didn't charge this month (last on ${s.lastDate}).`);
  if (apart && apart.total > 0) out.push(`${apart.label}: ${eur(apart.total)}.`);
  if (nw) out.push(`Net worth ${nw.change >= 0 ? "grew" : "fell"} by ${eur(nw.change)} to ${eur(nw.end)}.`);
  return out;
}

// ---------- Export ----------

const cell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The report as one CSV file: sections one after another, each with its own header. */
export function reportCsv(r: MonthlyReport): string {
  const lines: unknown[][] = [];
  const t = r.totals;
  lines.push(["tally monthly report", r.month], ["Made", r.generatedAt], []);
  lines.push(["Total", "This month", "Usual"]);
  lines.push(["Income", t.income, r.usual?.income ?? ""]);
  lines.push(["Spending (your net cost)", t.spending, r.usual?.spending ?? ""]);
  lines.push(["Paid back to you", t.reimbursements, ""]);
  lines.push(["Kept (income − spending)", t.net, r.usual?.net ?? ""]);
  lines.push(["Put into savings", t.saved, r.usual?.saved ?? ""]);
  if (r.apart) lines.push([r.apart.label, t.apart, r.usual?.apart ?? ""]);
  lines.push(["Household (your 50%)", r.household.mine, ""]);
  if (r.netWorth) lines.push(["Net worth at month end", r.netWorth.end, ""], ["Net worth change", r.netWorth.change, ""]);
  lines.push([], ["Category", "This month", "Usual", "Change"]);
  for (const c of r.categories) lines.push([c.category, c.amount, c.usual ?? "", c.change ?? ""]);
  lines.push([], ["Merchant", "Your cost", "Payments"]);
  for (const x of r.merchants) lines.push([x.name, x.amount, x.count]);
  lines.push([], ["Biggest payments", "Date", "Your cost", "Category"]);
  for (const x of r.biggest) lines.push([x.name, x.date, x.amount, x.category ?? ""]);
  lines.push([], ["Subscriptions", "Monthly", "Yearly", "Charged this month"]);
  lines.push([`${r.subscriptions.count} still charging`, r.subscriptions.monthly, r.subscriptions.yearly, r.subscriptions.charged]);
  for (const p of r.subscriptions.priceChanges) lines.push([`Price change: ${p.name}`, p.from, p.to, p.date]);
  for (const s of r.subscriptions.started) lines.push([`New: ${s.name}`, s.amount, "", s.date]);
  for (const s of r.subscriptions.stopped) lines.push([`Stopped: ${s.name}`, s.amount, "", s.lastDate]);
  lines.push([], ["Story"]);
  for (const s of r.story) lines.push([s]);
  return lines.map((l) => l.map(cell).join(",")).join("\n") + "\n";
}
