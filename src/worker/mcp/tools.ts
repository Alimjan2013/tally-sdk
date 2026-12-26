/**
 * What an AI connected over MCP can ask. A tool is a job ("why does this person owe me"), not a route: the fewer there
 * are, the better a model picks. They read through the same saved views as the app, so the numbers are the app's, and
 * everything they return goes through `withoutNumbers` (server.ts).
 */
import { z } from "zod";
import { listAlerts } from "../../core/alerts";
import { listConnections } from "../../core/bank/sync";
import type { NeonStore } from "../../core/db/neon-store";
import { findRows, lastPayments, readMonth } from "../../core/db/read-model";
import { addMonths, monthEnd } from "../../core/monthly-report";
import { categoryParts, myAmount, type MonthReport, type Txn } from "../../core/report";
import { addDays, fromCents, toCents } from "../../core/util";
import { view } from "../views";

/** What reports call a payment with no category. */
const NO_CATEGORY = "Uncategorised";
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-MM");

const sum = (list: number[]) => fromCents(list.reduce((s, x) => s + toCents(x), 0));
/** The first `most`, and how many that leaves out: a cut list must never look whole. */
const cut = <T>(list: T[], most: number) => ({ list: list.slice(0, most), left_out: Math.max(0, list.length - most) });

type Names = Map<string, string>;
const eventNames = async (store: NeonStore): Promise<Names> => {
  const [{ trips }, { groups }] = await Promise.all([view(store, "trips"), view(store, "groups")]);
  return new Map([...trips, ...groups].map((e) => [e.id, e.name]));
};

/** A payment as a model reads it: only what is there, so a list stays short. */
function payment(r: Txn, events: Names, home: string) {
  const event = [r.trip, r.group].flatMap((id) => (id ? [events.get(id) ?? id] : []));
  return {
    id: r.id,
    date: r.date,
    name: r.name,
    ...(r.bankName && r.bankName !== r.name ? { bank_text: r.bankName } : {}),
    account: r.account,
    amount: r.amountHome,
    ...(r.origCurrency && r.origCurrency !== home && r.origAmount != null ? { charged: `${r.origAmount} ${r.origCurrency}` } : {}),
    /** What it adds to or takes off your totals. */
    yours: myAmount(r),
    ...(r.counted?.lent ? { with_others: r.counted.lent } : {}),
    kind: r.kind,
    category: r.category,
    ...(r.to ? { to: r.to } : {}),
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

/** The payments that make up each category of a month, biggest first. */
function byCategory(rows: Txn[]) {
  const parts = categoryParts(rows);
  const out = new Map<string, { row: Txn; cost: number }[]>();
  for (const row of rows) for (const p of parts.get(row.id) ?? []) out.set(p.category, [...(out.get(p.category) ?? []), { row, cost: -p.amount }]);
  for (const list of out.values()) list.sort((a, b) => Math.abs(b.cost) - Math.abs(a.cost));
  return out;
}

const brief = (list: { row: Txn; cost: number }[] | undefined, most: number) => (list ?? []).slice(0, most).map(({ row, cost }) => ({ id: row.id, date: row.date, name: row.name, cost }));

export interface Tool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject<S>;
  run: (store: NeonStore, input: any) => Promise<unknown>;
}
const tool = <S extends z.ZodRawShape>(t: Omit<Tool<S>, "input" | "run"> & { input: S; run: (store: NeonStore, input: z.infer<z.ZodObject<S>>) => Promise<unknown> }): Tool => ({ ...t, input: z.strictObject(t.input) }) as unknown as Tool;

export const READ_TOOLS: Tool[] = [
  tool({
    name: "month_overview",
    title: "A month, alone or next to another",
    description:
      "What a month came to: income, spent, saved, paid for others, kept, spending by category and the biggest payments. With compare_to it also says which categories differ most between the two months and which payments are behind that. The current month is still running, so say so when you compare it.",
    input: { month: MONTH.optional().describe("Default: the current month."), compare_to: MONTH.optional().describe("An other month, often the one before.") },
    async run(store, { month, compare_to }) {
      const today = await store.today();
      const m = month ?? today.slice(0, 7);
      const now = await readMonth(store.db, store, m);
      const report = (x: string) => now.summary.report.months.find((r) => r.month === x);
      const mine = byCategory(now.rows);
      const biggest = [...mine.values()].flat().sort((a, b) => b.cost - a.cost);
      const out = {
        currency: now.summary.currency,
        ...(m === today.slice(0, 7) ? { still_running: `until ${monthEnd(m)}, today is ${today}` } : {}),
        totals: totals(report(m)) ?? { month: m, note: "No payments in this month." },
        by_category: report(m)?.byCategory ?? [],
        ...(report(m)?.outsideCategories ? { money_back_in_no_category: report(m)!.outsideCategories } : {}),
        biggest: brief(biggest, 10),
      };
      if (!compare_to) return out;
      const before = await readMonth(store.db, store, compare_to);
      const theirs = byCategory(before.rows);
      const cost = (x: string, c: string) => report(x)?.byCategory.find((k) => k.category === c)?.amount ?? 0;
      const differ = [...new Set([m, compare_to].flatMap((x) => report(x)?.byCategory.map((c) => c.category) ?? []))]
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
      "Search the payments by words, amount, dates, account, category or event; everything given has to match. Use it to find the payment a refund belongs to (same amount, earlier), to check whether a payment came in, or to add up a trip or a category. Totals cover every match, also those the list leaves out. An amount has no sign and also matches the original currency.",
    input: {
      text: z.string().min(1).max(100).optional().describe("Part of the name, the bank's text, the notes or the category."),
      amount: z.number().positive().optional(),
      within: z.number().min(0).optional().describe("How far the amount may be off. Default 0. Use a few percent after a currency exchange."),
      from: DAY.optional().describe("Default: 12 months before `to`."),
      to: DAY.optional().describe("Default: today."),
      account: z.string().optional().describe("Exact name, from the accounts tool."),
      category: z.string().optional().describe("Exact name, from the setup tool."),
      event: z.string().optional().describe("The id of a trip or group, from the setup tool."),
      needs_answer: z.literal(true).optional().describe("Only payments tally couldn't file."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 30."),
    },
    async run(store, q) {
      // A bank can date a line ahead of today.
      const to = q.to ?? addDays(await store.today(), 7);
      const from = q.from ?? `${addMonths(to.slice(0, 7), -12)}-01`;
      if (from > to) throw new Error("`from` is after `to`.");
      const [{ rows, summary }, events] = await Promise.all([
        findRows(store.db, store, { from, to, text: q.text, amount: q.amount, within: q.within, account: q.account, category: q.category === NO_CATEGORY ? "" : q.category, event: q.event, needsReview: q.needs_answer }),
        eventNames(store),
      ]);
      const { list, left_out } = cut(rows, q.limit ?? 30);
      const cost = (r: Txn) => (r.kind === "Spend" ? -myAmount(r) : 0);
      const cats = new Map<string, number[]>();
      for (const r of rows) if (cost(r)) cats.set(r.category ?? NO_CATEGORY, [...(cats.get(r.category ?? NO_CATEGORY) ?? []), cost(r)]);
      return {
        searched: { from, to },
        currency: summary.currency,
        found: rows.length,
        spent: sum(rows.map(cost)),
        spent_by_category: [...cats].map(([category, list]) => ({ category, amount: sum(list) })).sort((a, b) => b.amount - a.amount),
        payments: list.map((r) => payment(r, events, summary.currency)),
        ...(left_out ? { left_out } : {}),
      };
    },
  }),

  tool({
    name: "people",
    title: "Money between you and people",
    description:
      "Who has money of the user and whose money the user has. Without `person`: everyone's balance. With `person`: every entry behind it, and what nothing explains yet; the entries' `amount`s add up to the balance, so list them to explain it. A balance above 0 means they owe the user.",
    input: { person: z.string().min(1).max(100).optional().describe("A name or part of one, or a person_id.") },
    async run(store, { person }) {
      const { total, people, questions, same } = await store.places.list();
      const { currency } = await view(store, "settings");
      if (!person) return { currency, owed_to_user_in_all: total, people: people.map((p) => ({ name: p.who, person_id: p.personId, balance: p.amount, ...(p.small ? { small_leftover: true } : {}) })), maybe_the_same_person: same.map((s) => [s.a, s.b]) };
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
      "Everything tally wants an answer to, with its own best guess: payments it couldn't file, money with people that nothing explains, joint payments, receipts without a payment, new subscriptions, bills that are due and problems it found. Judge what the evidence settles and ask the user only about the rest, the biggest amounts first.",
    input: { limit: z.number().int().min(1).max(100).optional().describe("Payments to list. Default 40.") },
    async run(store, { limit }) {
      const [inbox, alerts, places, open, events] = await Promise.all([
        view(store, "inbox"),
        listAlerts(store.db),
        store.places.list(),
        findRows(store.db, store, { from: "1970-01-01", to: "9999-12-31", needsReview: true }),
        eventNames(store),
      ]);
      const { list, left_out } = cut([...open.rows].sort((a, b) => Math.abs(b.amountHome ?? 0) - Math.abs(a.amountHome ?? 0)), limit ?? 40);
      return {
        currency: open.summary.currency,
        payments: list.map((r) => {
          const s = inbox.suggestions[r.id];
          return { ...payment(r, events, open.summary.currency), ...(s ? { suggested: { kind: s.kind, category: s.category, to: s.to, person: s.personName, confidence: s.confidence, reason: s.reason } } : {}) };
        }),
        ...(left_out ? { payments_left_out: left_out } : {}),
        money_with_people: places.questions.map((q) => ({ name: q.who, ...(q.card ? { is_a_card: true } : {}), unexplained: q.amount, from: q.from, to: q.to, payment_ids: q.ids })),
        joint_payments: inbox.joint,
        receipts_without_payment: inbox.documents.map((d) => ({ id: d.receiptId, date: d.date, shop: d.store, total: d.total, currency: d.currency, kind: d.kind, due: d.dueDate })),
        subscriptions_to_confirm: inbox.recurring.map((r) => ({ id: r.id, name: r.name, amount: r.amount, every: r.every, price_changed: r.priceChanged })),
        bills_due_and_problems: alerts.map((a) => ({ title: a.title, text: a.text, since: a.firstSeen })),
      };
    },
  }),

  tool({
    name: "accounts",
    title: "Accounts, balances and bank syncs",
    description:
      "Each account's balance and when its lines last came in. Use it when a payment is missing: a bank shows it only once it has posted it, and an account fed by files has nothing after its last file.",
    input: {},
    async run(store) {
      const [{ accounts }, balances, connections] = await Promise.all([view(store, "accounts"), view(store, "balances"), listConnections(store.db)]);
      const last = await lastPayments(store.db, store);
      const synced = connections.flatMap((c) => c.accounts.map((a) => ({ ...a, last: c.lastSyncAt, status: c.status, error: c.lastError })));
      const names = [...new Set([...accounts.map((a) => a.name), ...balances.accounts.map((b) => b.account)])];
      return {
        worth_in_all: balances.netWorthHome,
        accounts: names.map((name) => {
          const def = accounts.find((a) => a.name === name);
          const b = balances.accounts.find((x) => x.account === name);
          const bank = synced.find((a) => a.ledgerAccount === name || a.balanceAccount === name);
          return {
            name,
            currency: def?.currency ?? b?.currency,
            ...(def?.joint ? { joint: true } : {}),
            ...(b ? { balance: b.balance, your_share: b.share, checked_against_bank: b.last?.date ?? null } : {}),
            last_payment: last.get(name) ?? null,
            ...(bank ? { bank_sync: { bank: bank.bank, last: bank.last, lines_until: bank.syncedUntil, bank_balance: bank.balance, bank_balance_at: bank.balanceAt, status: bank.status, error: bank.error } } : { bank_sync: null }),
          };
        }),
      };
    },
  }),

  tool({
    name: "history",
    title: "Why something is the way it is",
    description:
      "What was decided about payments, by whom, why, and what it was before. Give payment_id for one payment. Give month and since to see why a month that was over still changed: the answers given after `since` and the payments that came in late. It can't show a change in how tally itself counts.",
    input: {
      payment_id: z.uuid().optional(),
      month: MONTH.optional().describe("The month the payments are dated in."),
      since: DAY.optional().describe("Needed with month: only what happened from this day on."),
    },
    async run(store, { payment_id, month, since }) {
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
        ...(since ? { came_in_late: cut(added, 60) } : {}),
      };
    },
  }),

  tool({
    name: "setup",
    title: "How the user keeps their books",
    description: "The user's categories, rules, trips and groups, home currency and time zone. Read it before you suggest a category or judge a payment: their rules are how they want things filed.",
    input: {},
    async run(store) {
      const [settings, categories, { rules }, items, { trips }, { groups }, know] = await Promise.all([view(store, "settings"), store.categories.list(), view(store, "rules"), view(store, "rule-items"), view(store, "trips"), view(store, "groups"), store.know()]);
      return {
        today: await store.today(),
        ...settings,
        categories,
        categories_kept_apart: know.tags?.apart ?? [],
        rules_by_shop: rules.map((r) => ({ shop: r.merchant, kind: r.kind, category: r.category, ...(r.to ? { to: r.to } : {}), ...(r.share != null ? { share: r.share } : {}) })),
        other_rules: items.rules,
        trips: trips.map(({ id, name, start, end, notes }) => ({ id, name, start, end, ...(notes ? { notes } : {}) })),
        groups: groups.map((g) => ({ id: g.id, name: g.name, date: g.date })),
      };
    },
  }),
];
