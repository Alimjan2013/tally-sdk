/**
 * What an AI connected over MCP can ask. A tool is a job ("why does this person owe me"), not a route: the fewer there
 * are, the better a model picks. They read through the same saved views as the app, so the numbers are the app's, and
 * everything they return goes through `withoutNumbers` (server.ts).
 */
import { z } from "zod";
import { addMonths, monthEnd } from "../../core/monthly-report";
import { categoryParts, isExpense, isMove, isPayback, myAmount, type MonthReport, type Txn } from "../../core/report";
import { addDays, fromCents, toCents } from "../../core/util";
import { listAiChanges } from "../../sqlite/ai-apps";
import { listAlerts } from "../../sqlite/alerts";
import { listConnections } from "../../sqlite/bank";
import type { LedgerStore } from "../../sqlite/ledger";
import { findRows, lastPayments, readMonth, view } from "../reads";
import { loadWorth } from "../reports";
import { ID } from "./ids";
import { cut, DAY } from "./shared";

/** What reports call a payment with no category. */
const NO_CATEGORY = "Uncategorised";
/** Money paid back that belongs to no category someone spends in. */
const PAID_BACK = "Paid back, in no category";
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-MM");

const sum = (list: number[]) => fromCents(list.reduce((s, x) => s + toCents(x), 0));

type Names = Map<string, string>;
const eventNames = async (store: LedgerStore): Promise<Names> => {
  const { trips } = await view(store, "trips");
  return new Map(trips.map((e) => [e.id, e.name]));
};

const movedTo = (r: Txn) => (r.to === r.account ? "exchanged inside the account" : r.to ? `${(r.amountHome ?? 0) < 0 ? "to" : "from"} ${r.to === "person" ? "a person" : r.to}` : "between own accounts");

/** A payment as a model reads it: only what is there, so a list stays short. */
function payment(r: Txn, events: Names, home: string) {
  const event = r.trip ? [events.get(r.trip) ?? r.trip] : [];
  return {
    id: r.id,
    date: r.date,
    name: r.name,
    ...(r.bankName && r.bankName !== r.name ? { bank_text: r.bankName } : {}),
    account: r.account,
    amount: r.amountHome,
    ...(r.origCurrency && r.origCurrency !== home && r.origAmount != null ? { charged: `${r.origAmount} ${r.origCurrency}` } : {}),
    // A line with no account is an old receipt nothing in the bank was found for: it is in no total.
    ...(r.account ? {} : { only_a_receipt: true }),
    // What it adds to or takes off spending or income. Money that only moved does neither.
    ...(isMove(r) ? { moved: movedTo(r) } : {}),
    ...(r.kind && (!isMove(r) || r.counted?.amount) ? { yours: myAmount(r) } : {}),
    ...(r.counted?.lent ? { with_others: r.counted.lent } : {}),
    kind: r.kind,
    category: r.category,
    ...(r.share !== 1 ? { share: r.share } : {}),
    ...(r.needsReview ? { needs_answer: true } : {}),
    ...(event.length ? { event } : {}),
    ...(r.notes ? { notes: r.notes } : {}),
    ...(r.receiptItems ? { receipt_items: r.receiptItems } : {}),
  };
}

const totals = (m: MonthReport | undefined) =>
  m && {
    month: m.month,
    income: m.income,
    spent: m.spending,
    saved: m.saved,
    paid_for_others: m.laidOut,
    kept: m.kept,
    ...(m.apart ? { spent_includes_kept_apart: m.apart } : {}),
    ...(m.waiting ? { money_in_waiting_for_an_answer: m.waiting } : {}),
    ...(m.needsReview ? { payments_waiting_for_an_answer: m.needsReview } : {}),
  };

/** Every category's part of a month's spending, below 0 where more came back than went out. They add up to `spent`. */
function costs(m: MonthReport | undefined) {
  if (!m) return [];
  const below = m.belowZero ?? [];
  const rest = sum([m.outsideCategories, ...below.map((c) => -c.amount)]);
  return [...m.byCategory, ...below, ...(rest ? [{ category: PAID_BACK, amount: rest }] : [])];
}

/** The payments that make up each category of a month, biggest first. */
async function behind(store: LedgerStore, month: { rows: Txn[] }, report: MonthReport | undefined) {
  const { rows } = month;
  // Money back in an event may come off what the event cost, in whatever month that was.
  const events = [...new Set(rows.flatMap((r) => (isPayback(r) && r.trip ? [r.trip] : [])))];
  const more = await Promise.all(events.map((event) => findRows(store, { from: "1970-01-01", to: "9999-12-31", event })));
  const parts = categoryParts([...new Map([...rows, ...more.flatMap((m) => m.rows)].map((r) => [r.id, r])).values()]);
  const known = new Set(costs(report).map((c) => c.category));
  const out = new Map<string, { row: Txn; cost: number }[]>();
  for (const row of rows) {
    // With no cost of its category in this month, it is that category's all the same, if the report says so.
    const own = parts.get(row.id) ?? (isPayback(row) && myAmount(row) ? [{ category: row.category && known.has(row.category) ? row.category : PAID_BACK, amount: myAmount(row) }] : []);
    for (const p of own) out.set(p.category, [...(out.get(p.category) ?? []), { row, cost: -p.amount }]);
  }
  for (const list of out.values()) list.sort((a, b) => Math.abs(b.cost) - Math.abs(a.cost));
  return out;
}

const brief = (list: { row: Txn; cost: number }[] | undefined, most: number) => (list ?? []).slice(0, most).map(({ row, cost }) => ({ id: row.id, date: row.date, name: row.name, cost }));

export interface Tool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject<S>;
  run: (store: LedgerStore, input: any) => Promise<unknown>;
}
const tool = <S extends z.ZodRawShape>(t: Omit<Tool<S>, "input" | "run"> & { input: S; run: (store: LedgerStore, input: z.infer<z.ZodObject<S>>) => Promise<unknown> }): Tool => ({ ...t, input: z.strictObject(t.input) }) as unknown as Tool;

export const READ_TOOLS: Tool[] = [
  tool({
    name: "month_overview",
    title: "A month, alone or next to another",
    description:
      "What a month came to: income, spent, saved, paid for others, kept, spending by category (these add up to spent; below 0 means more came back than went out) and the biggest payments. With compare_to it also says which categories differ most between the two months and which payments are behind that; the differences add up to spent_difference. The current month is still running, so say so when you compare it. For more than two months (a trend, a usual month, a year) give `months` instead: every month's totals and categories in one answer.",
    input: { month: MONTH.optional().describe("Default: the current month."), compare_to: MONTH.optional().describe("An other month, often the one before."), months: z.number().int().min(2).max(24).optional().describe("How many months, up to and including `month`. Not with compare_to.") },
    async run(store, { month, compare_to, months }) {
      const today = await store.today();
      const m = month ?? today.slice(0, 7);
      if (months && compare_to) throw new Error("Give compare_to or months, not both.");
      const now = await readMonth(store, m);
      const report = (x: string) => now.summary.report.months.find((r) => r.month === x);
      if (months) {
        const list = now.summary.report.months.filter((r) => r.month <= m && r.month > addMonths(m, -months)).sort((a, b) => a.month.localeCompare(b.month));
        const by = new Map<string, Record<string, number>>();
        for (const r of list) for (const c of costs(r)) by.set(c.category, { ...by.get(c.category), [r.month]: c.amount });
        return {
          currency: now.summary.currency,
          ...(m === today.slice(0, 7) ? { still_running: `${m}, today is ${today}` } : {}),
          months: list.map(totals),
          // Of each month's `spent`; a month that isn't there had none.
          by_category: Object.fromEntries(by),
        };
      }
      const mine = await behind(store, now, report(m));
      const biggest = [...mine.values()].flat().sort((a, b) => b.cost - a.cost);
      const out = {
        currency: now.summary.currency,
        ...(m === today.slice(0, 7) ? { still_running: `until ${monthEnd(m)}, today is ${today}` } : {}),
        totals: totals(report(m)) ?? { month: m, note: "No payments in this month." },
        // They add up to `spent`; below 0 where more came back than went out.
        by_category: costs(report(m)),
        biggest: brief(biggest, 10),
      };
      if (!compare_to) return out;
      const before = await readMonth(store, compare_to);
      const theirs = await behind(store, before, report(compare_to));
      const cost = (x: string, c: string) => costs(report(x)).find((k) => k.category === c)?.amount ?? 0;
      const differ = [...new Set([m, compare_to].flatMap((x) => costs(report(x)).map((c) => c.category)))]
        .map((category) => ({ category, [m]: cost(m, category), [compare_to]: cost(compare_to, category), difference: sum([cost(m, category), -cost(compare_to, category)]) }))
        .filter((c) => c.difference)
        .sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
      return {
        ...out,
        compared_with: totals(report(compare_to)) ?? { month: compare_to, note: "No payments in this month." },
        spent_difference: sum([report(m)?.spending ?? 0, -(report(compare_to)?.spending ?? 0)]),
        differences: differ.map((d, i) => (i < 6 ? { ...d, payments: { [m]: brief(mine.get(d.category), 5), [compare_to]: brief(theirs.get(d.category), 5) } } : d)),
      };
    },
  }),

  tool({
    name: "find_payments",
    title: "Find payments",
    description:
      "Search the payments by words, amount, dates, account, category or event; everything given has to match. Look for several shops in one call: give all their names as `text`. Use it to find the payment a refund belongs to (same amount, earlier), to check whether a payment came in, or to add up a trip or a category. Totals cover every match, also those the list leaves out. An amount has no sign and also matches the original currency. Banks shorten and change names: when a search finds too little, try one word of the name, or the amount. A payment with `moved` is neither income nor spending.",
    input: {
      text: z.union([z.string().min(1).max(100), z.array(z.string().min(1).max(100)).min(1).max(20)]).optional().describe("Part of the name, the bank's text, the notes or the category. A list: any of them."),
      amount: z.number().positive().optional(),
      within: z.number().min(0).optional().describe("How far the amount may be off. Default 0. Use a few percent after a currency exchange."),
      from: DAY.optional().describe("Default: 12 months before `to`."),
      to: DAY.optional().describe("Default: today."),
      account: z.string().optional().describe("Exact name, from the accounts tool."),
      category: z.string().optional().describe("Exact name, from the setup tool."),
      event: ID.optional().describe("The id of an event, from the setup tool."),
      needs_answer: z.literal(true).optional().describe("Only payments tally couldn't file."),
      sort: z.enum(["newest", "biggest"]).optional().describe("Default: newest first. biggest: what cost or brought in most."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 30."),
    },
    async run(store, q) {
      // A bank can date a line ahead of today.
      const to = q.to ?? addDays(await store.today(), 7);
      const from = q.from ?? `${addMonths(to.slice(0, 7), -12)}-01`;
      if (from > to) throw new Error("`from` is after `to`.");
      const [subscriptions, { rows, summary }, events] = await Promise.all([
        q.text ? view(store, "subscriptions") : null,
        findRows(store, { from, to, text: q.text, amount: q.amount, within: q.within, account: q.account, category: q.category === NO_CATEGORY ? "" : q.category, event: q.event, needsReview: q.needs_answer }),
        eventNames(store),
      ]);
      const size = (r: Txn) => Math.abs(r.kind && !isMove(r) ? myAmount(r) : (r.amountHome ?? 0));
      const { list, left_out } = cut(q.sort === "biggest" ? [...rows].sort((a, b) => size(b) - size(a)) : rows, q.limit ?? 30);
      const words = [q.text ?? []].flat().map((x) => x.toLowerCase());
      const found = new Set(rows.map((r) => r.id));
      const renamed = (subscriptions?.items ?? [])
        .filter((s) => [s.name, s.merchant].some((n) => words.some((w) => n.toLowerCase().includes(w))))
        .flatMap((s) => s.charges.filter((c) => !found.has(c.id) && c.date >= from && c.date <= to).map((c) => ({ subscription: s.name, id: c.id, date: c.date, price: c.price, yours: c.mine })));
      const cost = (r: Txn) => (isExpense(r) || isPayback(r) ? -myAmount(r) : 0);
      const cats = new Map<string, number[]>();
      const months = new Map<string, number[]>();
      for (const r of rows) if (cost(r)) months.set(r.date.slice(0, 7), [...(months.get(r.date.slice(0, 7)) ?? []), cost(r)]);
      for (const r of rows) if (cost(r)) cats.set(r.category ?? NO_CATEGORY, [...(cats.get(r.category ?? NO_CATEGORY) ?? []), cost(r)]);
      return {
        searched: { from, to },
        currency: summary.currency,
        found: rows.length,
        spent: sum(rows.map(cost)),
        spent_by_category: [...cats].map(([category, list]) => ({ category, amount: sum(list) })).sort((a, b) => b.amount - a.amount),
        ...(months.size > 1 ? { spent_by_month: Object.fromEntries([...months].sort().map(([k, v]) => [k, sum(v)])) } : {}),
        payments: list.map((r) => payment(r, events, summary.currency)),
        ...(left_out ? { left_out } : {}),
        // The same subscription, printed another way by the bank. In no total above.
        ...(renamed.length ? { same_subscription_under_another_name: renamed } : {}),
      };
    },
  }),

  tool({
    name: "people",
    title: "Money between you and people",
    description:
      "Who has money of the user and whose money the user has. Without `person`: everyone's balance, with the latest entries of those where it isn't 0. With `person`: every entry behind it, and what nothing explains yet; the entries' `amount`s add up to the balance, so list them to explain it. A balance above 0 means they owe the user.",
    input: { person: z.string().min(1).max(100).optional().describe("A name or part of one, or a person_id.") },
    async run(store, { person }) {
      const { total, people, questions, same } = await store.places.list();
      const { currency } = await view(store, "settings");
      if (!person) return { currency, owed_to_user_in_all: total, people: people.map((p) => ({ name: p.who, person_id: p.personId, balance: p.amount, ...(p.small ? { small_leftover: true } : {}), ...(Math.round(p.amount) ? { latest: p.entries.slice(0, 5).map((e) => ({ date: e.date, name: e.name, amount: e.amount, ...(e.message ? { message: e.message } : {}) })), ...(p.entries.length > 5 ? { older_entries: p.entries.length - 5 } : {}) } : {}) })), maybe_the_same_person: same.map((s) => [s.a, s.b]) };
      const known = await store.people.list();
      const wanted = person.toLowerCase();
      const named = (p: { who: string; personId: string | null }) => [p.who, ...(known.find((k) => k.id === p.personId)?.aliases ?? [])].map((n) => n.toLowerCase());
      const exact = people.filter((p) => p.personId === person || named(p).includes(wanted));
      const found = exact.length ? exact : people.filter((p) => named(p).some((n) => n.includes(wanted)));
      if (!found.length) throw new Error(`Nobody called "${person}" here. Leave \`person\` out to list everyone.`);
      if (found.length > 1) return { several_match: found.map((p) => ({ name: p.who, person_id: p.personId, balance: p.amount })), note: "Ask which one, or call again with a person_id." };
      const p = found[0]!;
      const { list, left_out } = cut(p.entries, 150);
      return {
        currency,
        name: p.who,
        person_id: p.personId,
        balance: p.amount,
        entries: list.map((e) => ({
          id: e.id,
          date: e.date,
          name: e.name,
          amount: e.amount,
          payment: e.line,
          ...(e.paid ? { charged: `${e.paid.amount} ${e.paid.currency}` } : {}),
          ...(e.as ? { counts_as: e.as } : {}),
          ...(e.message ? { message: e.message } : {}),
          explained_by: e.why ?? "nothing yet",
        })),
        ...(left_out ? { left_out } : {}),
        open_question: questions.find((q) => q.who === p.who) ?? null,
      };
    },
  }),

  tool({
    name: "to_do",
    title: "What waits for the user",
    description:
      "Everything tally wants an answer to, with its own best guess: payments it couldn't file, money with people that nothing explains, joint payments, money that came back, receipts without a payment, new subscriptions, subscriptions that should have been charged by now, bills that are due and problems it found. What each question rests on is in here (`last_charges`, `payments`, `fits`), and an empty list means nothing of that kind waits: go straight to an answer, and search only for what is still unclear. Judge what the evidence settles and ask the user only about the rest, the biggest amounts first.",
    input: { limit: z.number().int().min(1).max(100).optional().describe("Payments to list. Default 40.") },
    async run(store, { limit }) {
      const [subscriptions, today, inbox, alerts, places, open, events] = await Promise.all([
        view(store, "subscriptions"),
        store.today(),
        view(store, "inbox"),
        listAlerts(store.db),
        store.places.list(),
        findRows(store, { from: "1970-01-01", to: "9999-12-31", needsReview: true }),
        eventNames(store),
      ]);
      const { list, left_out } = cut([...open.rows].sort((a, b) => Math.abs(b.amountHome ?? 0) - Math.abs(a.amountHome ?? 0)), limit ?? 40);
      const charged = new Map(subscriptions.items.map((i) => [i.id, i]));
      const between = new Map(places.people.flatMap((p) => p.entries.map((e) => [e.id, e])));
      return {
        currency: open.summary.currency,
        payments: list.map((r) => {
          const s = inbox.suggestions[r.id];
          return { ...payment(r, events, open.summary.currency), ...(s ? { suggested: { kind: s.kind, category: s.category, to: s.to, person: s.personName, confidence: s.confidence, reason: s.reason } } : {}) };
        }),
        ...(left_out ? { payments_left_out: left_out } : {}),
        money_with_people: places.questions.map((q) => ({ name: q.who, unexplained: q.amount, payments: q.ids.map((id) => ((e) => ({ id, ...(e ? { date: e.date, amount: e.line, ...(e.message ? { message: e.message } : {}) } : {}) }))(between.get(id))) })),
        joint_payments: inbox.joint,
        money_that_came_back: places.returned.map((q) => ({ payment_id: q.id, name: q.who, ...(q.joint ? { through_the_joint_account: true } : {}), went: q.first, came_back: q.back, likely: q.likely })),
        receipts_without_payment: inbox.documents.map((d) => ({ id: d.receiptId, date: d.date, shop: d.store, total: d.total, currency: d.currency, kind: d.kind, due: d.dueDate, fits: d.candidates.slice(0, 3).map((c) => ({ payment_id: c.id, date: c.date, name: c.name, amount: c.amountHome, ...(c.exact ? { same_amount: true } : {}) })) })),
        subscriptions_to_confirm: inbox.recurring.map((r) => {
          const i = charged.get(r.id);
          return {
            id: r.id,
            name: r.name,
            amount: r.amount,
            every: r.every,
            category: r.category,
            ...(r.also && r.status === "suggested" ? { seems_the_same_as: r.wasName } : {}),
            ...(r.priceChanged ? { price_before: r.amountSeen } : {}),
            ...(i ? { account: i.account, last_charges: i.charges.slice(-4).reverse().map((c) => ({ date: c.date, price: c.price })) } : {}),
          };
        }),
        subscriptions_not_charged_yet: subscriptions.upcoming.filter((u) => u.date < today).map((u) => ({ name: u.name, expected: u.date, amount: u.amount })),
        bills_due_and_problems: alerts.map((a) => ({ title: a.title, text: a.text, since: a.firstSeen })),
      };
    },
  }),

  tool({
    name: "accounts",
    title: "Accounts, balances and bank syncs",
    description:
      "Each account's balance and when its lines last came in. Use it when a payment is missing: a bank shows it only once it has posted it, and an account fed by files has nothing after its last file. owed_to_a_bank: what the user still owes on that bank's cards and loans, below 0. not_in_worth_yet: nobody has said what is there or owed, so worth_in_all leaves it out; say so. loans: loans with set payments, what is repaid and put by for each, and what to put by a month to have every payment ready; worth_in_all leaves them out too.",
    input: {},
    async run(store) {
      const [{ accounts }, balances, connections] = await Promise.all([view(store, "accounts"), view(store, "balances"), listConnections(store.db)]);
      const last = await lastPayments(store);
      const synced = connections.flatMap((c) => c.accounts.map((a) => ({ ...a, last: c.lastSyncAt, status: c.status, error: c.lastError })));
      const names = [...new Set([...accounts.map((a) => a.name), ...balances.accounts.map((b) => b.account)])];
      return {
        worth_in_all: balances.netWorthHome,
        ...(balances.unknown.length ? { not_in_worth_yet: balances.unknown.map((u) => ({ name: u.name, currency: u.currency, ...(u.owed ? { owed_to_a_bank: true } : {}) })) } : {}),
        ...(balances.loans.length ? { loans: balances.loans.map(({ open, monthly, savedIn, ...l }) => ({ ...l, not_covered: open, put_by_monthly: monthly, put_by_in: savedIn })) } : {}),
        accounts: names.map((name) => {
          const def = accounts.find((a) => a.name === name);
          const b = balances.accounts.find((x) => x.account === name);
          const bank = synced.find((a) => a.ledgerAccount === name || a.balanceAccount === name);
          return {
            name,
            currency: def?.currency ?? b?.currency,
            ...(def?.joint ? { joint: true } : {}),
            ...(def?.kind === "owed" ? { owed_to_a_bank: true } : {}),
            ...(b ? { balance: b.balance, your_share: b.share, checked_against_bank: b.last?.date ?? null } : {}),
            last_payment: last.get(name) ?? null,
            ...(bank ? { bank_sync: { bank: bank.bank, last: bank.last, lines_until: bank.syncedUntil, bank_balance: bank.balance, bank_balance_at: bank.balanceAt, status: bank.status, error: bank.error } } : { bank_sync: null }),
          };
        }),
      };
    },
  }),

  tool({
    name: "net_worth",
    title: "What the user is worth, over time",
    description:
      "What everything together was worth at the start and the end of a stretch of days, and the days it moved most. from_payments is what bank lines explain; from_balance_checks is the rest: a balance set right by hand, or investments that changed in value. Use it for why it rose or fell, then month_overview or find_payments for the payments of those days.",
    input: { from: DAY.describe("The first day whose changes count."), to: DAY.optional().describe("Default: today.") },
    async run(store, { from, to }) {
      const today = await store.today();
      const end = to && to < today ? to : today;
      if (from > end) throw new Error("`from` is after `to`, or in the future.");
      if (Date.parse(end) - Date.parse(from) > 800 * 86_400_000) throw new Error("At most 800 days at a time.");
      const [{ points, knownFrom }, { currency }] = await Promise.all([loadWorth(store, addDays(from, -1), end, store.fetch), view(store, "settings")]);
      const days = points.slice(1).map((p, i) => ({ date: p.date, change: sum([p.total, -points[i]!.total]), from_payments: p.flow, from_balance_checks: sum([p.total, -points[i]!.total, -p.flow]) }));
      const [start, last] = [points[0]!, points.at(-1)!];
      return {
        currency,
        start: { day: start.date, worth: start.total },
        end: { day: last.date, worth: last.total },
        change: sum([last.total, -start.total]),
        from_payments: sum(days.map((d) => d.from_payments)),
        from_balance_checks: sum(days.map((d) => d.from_balance_checks)),
        month_ends: points.filter((p) => p.date === monthEnd(p.date.slice(0, 7))).map((p) => ({ day: p.date, worth: p.total })),
        biggest_days: [...days].filter((d) => d.change).sort((a, b) => Math.abs(b.change) - Math.abs(a.change)).slice(0, 10),
        ...(knownFrom && knownFrom <= start.date ? {} : { estimated_before: knownFrom ?? "all of it", note: "Before that day some accounts had no balance check, so their part is worked back from their payments." }),
      };
    },
  }),

  tool({
    name: "subscriptions",
    title: "Subscriptions and fixed costs",
    description: "What comes back every month or year: the user's part of it, the next charges of the coming 60 days, price changes, the last charges, and the ones gone quiet. `late` means it was expected by now and no bank line shows it yet.",
    input: {},
    async run(store) {
      const [s, { currency }, today] = await Promise.all([view(store, "subscriptions"), view(store, "settings"), store.today()]);
      return {
        currency,
        a_month_in_all: s.monthlyTotal,
        a_year_in_all: s.yearlyTotal,
        subscriptions_a_month: s.subscriptions.monthly,
        fixed_costs_a_month: s.fixedCosts.monthly,
        next: s.upcoming.map((u) => ({ date: u.date, name: u.name, amount: u.amount, ...(u.date < today ? { late: true } : {}) })),
        subscriptions: s.items.map((i) => ({
          name: i.name,
          every: i.every,
          yours: i.charge,
          price: i.price,
          category: i.category,
          account: i.account,
          ...(i.fixed ? { fixed_cost: true } : {}),
          ...(i.status === "suggested" ? { not_confirmed_by_user: true } : {}),
          ...(i.quiet ? { gone_quiet_since: i.lastDate } : {}),
          last_charges: i.charges.slice(-4).reverse().map((c) => ({ id: c.id, date: c.date, price: c.price })),
        })),
        price_changes: s.priceChanges.map(({ name, date, from, to }) => ({ name, date, from, to })),
      };
    },
  }),

  tool({
    name: "history",
    title: "Why something is the way it is",
    description:
      "What was decided about payments, by whom, why, and what it was before. Give payment_id for one payment. Give month and since to see why a month that was over still changed: the answers given after `since` and the payments that came in late. Give nothing for the latest changes made by an AI, with the change_id that undoes each. It can't show a change in how tally itself counts.",
    input: {
      payment_id: ID.optional(),
      month: MONTH.optional().describe("The month the payments are dated in."),
      since: DAY.optional().describe("Needed with month: only what happened from this day on."),
    },
    async run(store, { payment_id, month, since }) {
      if (!payment_id && !month && !since)
        return {
          changes_by_ai: (await listAiChanges(store.db, 30)).map((c) => ({ change_id: c.id, at: c.at, by: c.app, why: c.why, payments: c.did.payments.length + c.did.added.length + (c.did.more ?? 0), ...(c.did.answers ? { answers: c.did.answers.length } : {}), months: c.did.months, ...(c.undone ? { undone: c.undone } : {}) })),
        };
      if (!payment_id === !month) throw new Error("Give either payment_id, or month and since.");
      if (month && !since) throw new Error("Give `since` too: everything ever said about a month is too much.");
      const found = await store.history(payment_id ? { rowId: payment_id } : { from: `${month}-01`, to: monthEnd(month!), since });
      const { added } = found;
      // What came in late says it all by itself: how it was filed on the way in is no change.
      const late = new Set(added.map((r) => r.id));
      const changes = found.changes.filter((c) => c.by === "you" || !c.changed.every((x) => late.has(x.row.id)));
      const events = await eventNames(store);
      const people = new Map((await store.people.list()).map((p) => [p.id, p.name]));
      // Ids mean nothing to the user: names where there are any.
      const named = (v: unknown): unknown => (typeof v === "string" ? (events.get(v) ?? people.get(v) ?? v) : Array.isArray(v) ? v.map(named) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, named(x)])) : v);
      const { list, left_out } = cut(changes, 60);
      return {
        changes: list.map((c) => ({
          at: c.at,
          by: c.by === "you" ? "the user" : c.by,
          why: c.reason,
          ...(c.undone ? { undone: c.undone } : {}),
          changed: c.changed.slice(0, 20).map((x) => ({ ...(payment_id ? {} : { payment: x.row }), what: x.field, before: named(x.before), now: named(x.now), ...(x.person ? { person: x.person } : {}) })),
          ...(c.changed.length > 20 ? { changed_left_out: c.changed.length - 20 } : {}),
        })),
        ...(left_out ? { left_out } : {}),
        ...(since ? { came_in_late: { payments: added.length, sum_of_amounts: sum(added.map((r) => r.amountHome ?? 0)), ...cut([...added].sort((a, b) => Math.abs(b.amountHome ?? 0) - Math.abs(a.amountHome ?? 0)), 60) } } : {}),
      };
    },
  }),

  tool({
    name: "setup",
    title: "How the user keeps their books",
    description: "The user's accounts, categories, rules by shop, habits in their own words, events (trips, or payments that belong together), home currency and time zone. Read it before you suggest a category or file a payment: their rules and habits are how they want it done.",
    input: { all_rules: z.literal(true).optional().describe("Also the general rules tally files new bank lines by (long). Only when the user asks how their rules work.") },
    async run(store, { all_rules }) {
      const [settings, categories, { rules }, items, { trips }, know, habits, { accounts }] = await Promise.all([view(store, "settings"), store.categories.list(), view(store, "rules"), all_rules ? view(store, "rule-items") : null, view(store, "trips"), store.know(), store.habits.list(), view(store, "accounts")]);
      return {
        today: await store.today(),
        ...settings,
        ...(habits.length ? { habits } : {}),
        accounts: accounts.map((a) => ({ name: a.name, currency: a.currency, ...(a.joint ? { joint: true } : {}) })),
        categories,
        categories_kept_apart: know.tags?.apart ?? [],
        rules_by_shop: rules.map((r) => ({ shop: r.merchant, kind: r.kind, category: r.category, ...(r.to ? { to: r.to } : {}), ...(r.share != null ? { share: r.share } : {}) })),
        ...(items ? { other_rules: items.rules.filter((r) => r.on).map((r) => ({ when: r.when, then: r.then })) } : {}),
        events: trips.map(({ id, name, start, end, notes }) => ({ id, name, start, end, ...(notes ? { notes } : {}) })),
      };
    },
  }),
];
