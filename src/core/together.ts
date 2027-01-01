/**
 * Several operations as one change: worked out on a copy of the ledger first, so what they do can be shown before
 * anything is saved, saved all or none, and taken back whole. Each operation keeps its own batches, so a part of it can
 * still be undone alone in the app; what puts all of it back is kept beside it (`Trace`).
 */
import { knowFrom } from "./know";
import { entriesOn } from "./debts";
import { whoseOf } from "./joint";
import { inSharedEvent } from "./steps/groups";
import { currentOf, REMOVED, type Core, type Judgment, type Thing } from "./project";
import { homeCurrency } from "./currency";
import { countedRows } from "./places/counted";
import { buildReport, myAmount, type Txn } from "./report";
import { priceChanged, recurringOf } from "./ops/decisions";
import { LATER, placesOf } from "./ops/places";
import { answerOn } from "./places/read";
import { RETURNED } from "./places/returned";
import { applyTo, type Change, type Store } from "./store";
import { keepsDebts } from "./undo";
import { fromCents, toCents } from "./util";
import { judge, viewOf, type Loaded } from "./view";

/** What one change left behind: enough to take it back. */
export interface Trace {
  /** Judgments it made. */
  said: string[];
  /** Judgments it took back. */
  unsaid: string[];
  /** Facts it added. */
  facts: string[];
  /** Things it made (`before` null), changed, or removed (`after` null). */
  things: { before: Thing | null; after: Thing | null }[];
}

/** A copy of `core` to try operations on. With `reason`, what you say in it carries that. */
export function draft(core: Core, reason?: string): Store & { changes: Change[]; now(): Core } {
  let now = core;
  const changes: Change[] = [];
  return {
    changes,
    now: () => now,
    load: async () => now,
    async apply(list) {
      // Ids are given here, so what is saved later is what was tried.
      const own = list.map((c): Change => {
        if (c.op === "judge") return { ...c, judgment: { ...c.judgment, id: c.judgment.id ?? crypto.randomUUID(), reason: (c.judgment.by === "you" ? reason : undefined) ?? c.judgment.reason } };
        return c.op === "putThing" ? { ...c, thing: { ...c.thing, id: c.thing.id ?? crypto.randomUUID() } } : c;
      });
      now = applyTo(now, own, new Date().toISOString());
      changes.push(...own);
    },
  };
}

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => same((a as any)[k], (b as any)[k]));
};

export function traceOf(before: Core, after: Core): Trace {
  const had = new Map(before.judgments.map((j) => [j.id, j]));
  const facts = new Set(before.facts.map((f) => f.id));
  const was = new Map(before.things.map((t) => [t.id, t]));
  const is = new Map(after.things.map((t) => [t.id, t]));
  return {
    said: after.judgments.filter((j) => !had.has(j.id)).map((j) => j.id),
    unsaid: after.judgments.filter((j) => j.undone && had.get(j.id)?.undone === null).map((j) => j.id),
    facts: after.facts.filter((f) => !facts.has(f.id)).map((f) => f.id),
    things: [...new Set([...was.keys(), ...is.keys()])].flatMap((id) => (same(was.get(id), is.get(id)) ? [] : [{ before: was.get(id) ?? null, after: is.get(id) ?? null }])),
  };
}

/** Two traces of one change made in steps, the earlier first. */
export function mergeTraces(a: Trace, b: Trace): Trace {
  const things = new Map(a.things.map((t) => [(t.after ?? t.before)!.id, t]));
  for (const t of b.things) {
    const id = (t.after ?? t.before)!.id;
    things.set(id, { before: things.has(id) ? things.get(id)!.before : t.before, after: t.after });
  }
  const mine = new Set(a.said);
  return { said: [...a.said, ...b.said], unsaid: [...a.unsaid, ...b.unsaid.filter((id) => !mine.has(id))], facts: [...a.facts, ...b.facts], things: [...things.values()].filter((t) => t.before || t.after) };
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** `now` with what went from `before` to `after` put back; what changed since then stays. */
function putBack(now: unknown, after: unknown, before: unknown): unknown {
  if (same(now, after)) return before;
  if (Array.isArray(now) && Array.isArray(after)) {
    const was = Array.isArray(before) ? before : [];
    const has = (list: unknown[], x: unknown) => list.some((y) => same(x, y));
    return [...now.filter((x) => has(was, x) || !has(after, x)), ...was.filter((x) => !has(after, x) && !has(now, x))];
  }
  if (!isPlain(now) || !isPlain(after)) return now;
  const was = isPlain(before) ? before : {};
  return Object.fromEntries(
    [...new Set([...Object.keys(now), ...Object.keys(was)])].flatMap((k) => {
      const v = same(after[k], was[k]) ? now[k] : putBack(now[k], after[k], was[k]);
      return v === undefined ? [] : [[k, v]];
    }),
  );
}

const about = (l: Loaded, j: Judgment) => {
  const id = j.field === "debt" ? j.value?.txn : j.subjectId;
  const r = l.rows.find((x) => x.id === id);
  return r ? `"${r.name}" (${r.date})` : "Part of this";
};

/**
 * The changes that take a traced change back. Throws, naming the payment, when something said since rests on it.
 * `again`: what speaks again is said anew, by its old id, so another trace that made it can be told its new one.
 */
export function undoTrace(core: Core, trace: Trace): { changes: Change[]; again: Map<string, string> } {
  const l = viewOf(core);
  const byId = new Map(core.judgments.map((j) => [j.id, j]));
  const mine = trace.said.flatMap((id) => byId.get(id) ?? []);
  const open = mine.filter((j) => !j.undone);
  const back = trace.unsaid.flatMap((id) => byId.get(id) ?? []);
  const own = new Set(trace.said);
  const newest = currentOf(core.judgments);
  const again = new Map(back.map((j) => [j.id, crypto.randomUUID()]));
  const changedSince = (j: Judgment) => new Error(`${about(l, j)} was changed again since, so this can't be undone as a whole. Undo the later change first, or change it directly.`);
  // What was said before can't speak again over something said later.
  for (const j of back) {
    const n = newest(j.subjectType, j.subjectId, j.field);
    if (j.field !== "debt" && n && !own.has(n.id) && n.created > j.undone!) throw changedSince(j);
  }
  // Split again since: the later split goes by the bill, not by this one, so this one is no longer there to take away.
  for (const j of mine) if (j.undone && j.field === "debt" && j.value?.txn && entriesOn(l, j.value.txn).some((x) => !own.has(x.id))) throw changedSince(j);

  const changes: Change[] = [
    ...open.map((j): Change => ({ op: "undoJudgment", id: j.id })),
    ...back.map((j): Change => ({ op: "judge", judgment: { id: again.get(j.id), subject: j.subjectType, of: j.subjectId, field: j.field, value: j.value, by: j.by, confidence: j.confidence, reason: j.reason, proposed: j.proposed, batch: j.batch } })),
  ];

  const facts = new Map(core.facts.map((f) => [f.id, f]));
  for (const id of trace.facts) {
    const f = facts.get(id);
    if (f) changes.push(judge({ id, field: "ignore", value: f.type === "bank" ? REMOVED : true, by: "you", reason: "Undone" }));
  }

  for (const { before, after } of trace.things) {
    const now = core.things.find((t) => t.id === (after ?? before)!.id);
    if (!after) {
      if (!now) changes.push({ op: "putThing", thing: before! });
    } else if (now && (before || !same(now, after))) {
      const was = before ?? { ...after, data: {} };
      changes.push({ op: "setThing", id: now.id, set: { name: putBack(now.name, after.name, was.name) as string, archived: putBack(now.archived, after.archived, was.archived) as boolean, data: putBack(now.data, after.data, was.data) as Record<string, unknown> } });
    }
  }
  // What it made goes too, unless something else uses it by now.
  const then = applyTo(core, changes, new Date().toISOString());
  const said = then.judgments.filter((j) => !j.undone);
  let made = trace.things.flatMap(({ before, after }) => (!before && after && same(then.things.find((t) => t.id === after.id), after) ? [after] : []));
  // Things made together may use each other (an account and its rules): only what stays counts as a use.
  for (let stay = true; stay; ) {
    const goes = new Set(made.map((t) => t.id));
    const used = made.filter((x) => {
      const uses = (v: unknown) => ((s) => s.includes(`"${x.id}"`) || s.includes(JSON.stringify(x.name)))(JSON.stringify(v) ?? "");
      return said.some((j) => j.subjectId === x.id || uses(j.value)) || then.things.some((t) => !goes.has(t.id) && uses(t.data));
    });
    stay = used.length > 0;
    made = made.filter((x) => !used.includes(x));
  }
  for (const x of made) changes.push({ op: "removeThing", id: x.id });

  // What people owe rests on what a payment is, so that can't go from under an entry made since.
  const next = viewOf(applyTo(core, changes, new Date().toISOString()));
  const rows = new Map(next.rows.map((r) => [r.id, r]));
  const restored = new Set(back.map((j) => j.value?.txn));
  for (const t of l.rows) {
    if (!entriesOn(next, t.id).length || restored.has(t.id)) continue;
    const r = rows.get(t.id);
    if (r) keepsDebts(next, t, { kind: r.kind, to: r.to, share: r.share });
  }
  for (const id of trace.facts) {
    const t = l.rows.find((r) => r.id === id);
    if (!t) continue;
    if (entriesOn(next, id).length || inSharedEvent(next, id)) throw new Error(`"${t.name}" (${t.date}) is part of what someone and you owe each other by now. Take it off their balance first.`);
    if (facts.get(id)!.data.wasByHand) throw new Error(`The bank's own line for "${t.name}" (${t.date}) came in since and took its place, so it stays.`);
  }
  return { changes, again };
}

// ---------- what a change does ----------

type Shown = Pick<Txn, "name" | "kind" | "category" | "share" | "notes"> & { to: string | null; event: string[]; needs_answer: boolean; yours: number };

/** Something tally asks, and what it was told. `null`: not answered. */
export interface Answered {
  about: "subscription" | "new_price" | "receipt" | "joint_payment" | "money_with_person" | "money_came_back";
  /** Of the subscription, the receipt or the payment. */
  id: string;
  name: string;
  date?: string;
  amount: number | null;
  /** Of `amount`, where it isn't the home currency. */
  currency?: string;
  every?: "month" | "year";
  /** subscription: yes / no. new_price: seen. receipt: the name of its payment. The others: as the answer_questions tool calls it. */
  was: string | null;
  now: string | null;
}

export interface Effect {
  payments: { id: string; date: string; name: string; amount: number | null; was: Partial<Shown>; now: Partial<Shown> }[];
  /** Payments that are new, or gone. */
  added: { id: string; date: string; name: string; amount: number | null; kind: string | null; category: string | null; yours: number }[];
  removed: { id: string; date: string; name: string; amount: number | null }[];
  /** Answers that show in no payment above. Left out when there are none. */
  answers?: Answered[];
  /** How many more were added than are listed: an import can bring a thousand. */
  more?: number;
  balances: { name: string; was: number; now: number }[];
  months: { month: string; spent?: { was: number; now: number }; income?: { was: number; now: number }; saved?: { was: number; now: number }; kept?: { was: number; now: number } }[];
}

const monthsOf = (l: Loaded) => new Map(buildReport(countedRows(l), knowFrom(l.things)).months.map((m) => [m.month, m]));
const factOf = (r: Txn) => ({ id: r.id, date: r.date, name: r.name, amount: r.amountHome });

/** Everything tally was told that a payment's own fields may not show, by what it is about. `is` is what tells two answers apart. */
function answersIn(l: Loaded) {
  const out = new Map<string, Omit<Answered, "was" | "now"> & { is: string | null; say: string | null }>();
  const add = (a: Omit<Answered, "was" | "now">, is: string | null, say = is) => out.set(`${a.about} ${a.id}`, { ...a, is, say });
  for (const r of recurringOf(l)) {
    const about = { id: r.id, name: r.name, amount: r.amount, every: r.every };
    add({ about: "subscription", ...about }, r.status === "active" ? "yes" : r.status === "dismissed" ? "no" : null);
    add({ about: "new_price", ...about }, priceChanged(r) ? null : "seen");
  }
  const rows = new Map(l.rows.map((r) => [r.id, r]));
  const home = homeCurrency(l.things);
  for (const d of l.documents) if (!d.removed) add({ about: "receipt", id: d.receiptId, name: d.store ?? d.docRef ?? "", date: d.date, amount: d.total, ...(d.currency && d.currency !== home ? { currency: d.currency } : {}) }, d.txnId, d.txnId && (rows.get(d.txnId)?.name ?? d.txnId));
  const people = new Map(l.things.map((t) => [t.id, t.name]));
  for (const r of countedRows(l)) {
    add({ about: "joint_payment", ...factOf(r) }, whoseOf(l, r.id));
    add({ about: "money_came_back", ...factOf(r) }, l.current("fact", r.id, RETURNED)?.value?.was ?? null);
    const a = answerOn(l, r.id);
    // Called even: the balance says it.
    if (a && "even" in a) continue;
    const later = l.current("fact", r.id, LATER)?.value;
    if (!a) add({ about: "money_with_person", ...factOf(r) }, later ? `later ${later}` : null, later ? "ask_later" : null);
    else if (a.in === "mine") add({ about: "money_with_person", ...factOf(r) }, "settles_older_debt");
    else if (a.in === "outside") add({ about: "money_with_person", ...factOf(r) }, a.income ? "earned" : "spent");
    else add({ about: "money_with_person", ...factOf(r) }, `with ${a.personId ?? ""}`, a.personId ? `with ${people.get(a.personId) ?? a.personId}` : "still_with_them");
  }
  return out;
}

function answersOf(a: Loaded, b: Loaded, shown: ReadonlySet<string>): Answered[] {
  const [was, is] = [answersIn(a), answersIn(b)];
  return [...is].flatMap(([key, { is: now, say, ...about }]) => {
    const old = was.get(key);
    // A price that moves is no answer, only seeing it is.
    if ((old?.is ?? null) === now || shown.has(about.id) || (about.about === "new_price" && (!old || !now))) return [];
    return [{ ...about, was: old?.say ?? null, now: say }];
  });
}

/** What is different in the books: each payment, each person's balance, and what the months come to. */
export function effectOf(before: Core, after: Core, today: string): Effect {
  const [a, b] = [viewOf(before), viewOf(after)];
  const names = new Map([...a.things, ...b.things].map((t) => [t.id, t.name]));
  const shown = (r: Txn): Shown => ({
    name: r.name,
    kind: r.kind,
    category: r.category,
    to: r.to ?? null,
    share: r.share,
    notes: r.notes,
    event: r.trip ? [names.get(r.trip) ?? r.trip] : [],
    needs_answer: r.needsReview,
    yours: r.kind ? myAmount(r) : 0,
  });
  const was = new Map(countedRows(a).map((r) => [r.id, r]));
  const is = new Map(countedRows(b).map((r) => [r.id, r]));
  const payments: Effect["payments"] = [];
  for (const [id, r] of is) {
    const old = was.get(id);
    if (!old) continue;
    const [x, y] = [shown(old), shown(r)];
    const keys = (Object.keys(y) as (keyof Shown)[]).filter((k) => !same(x[k], y[k]));
    if (keys.length) payments.push({ ...factOf(r), was: Object.fromEntries(keys.map((k) => [k, x[k]])), now: Object.fromEntries(keys.map((k) => [k, y[k]])) });
  }
  const owes = (l: Loaded) => new Map(placesOf(l, today).people.map((p) => [p.who, p.amount]));
  const [owed, owe] = [owes(a), owes(b)];
  const [then, now] = [monthsOf(a), monthsOf(b)];
  const pair = (x = 0, y = 0) => (toCents(x) === toCents(y) ? undefined : { was: fromCents(toCents(x)), now: fromCents(toCents(y)) });
  const changedOnly = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const answers = answersOf(a, b, new Set(payments.map((p) => p.id)));
  return {
    payments,
    ...(answers.length ? { answers } : {}),
    added: [...is.values()].filter((r) => !was.has(r.id)).map((r) => ({ ...factOf(r), kind: r.kind, category: r.category, yours: shown(r).yours })),
    removed: [...was.values()].filter((r) => !is.has(r.id)).map(factOf),
    balances: [...new Set([...owed.keys(), ...owe.keys()])].flatMap((name) => ((d) => (d ? [{ name, ...d }] : []))(pair(owed.get(name), owe.get(name)))),
    months: [...new Set([...then.keys(), ...now.keys()])].sort().flatMap((month) => {
      const [x, y] = [then.get(month), now.get(month)];
      const m = changedOnly({ spent: pair(x?.spending, y?.spending), income: pair(x?.income, y?.income), saved: pair(x?.saved, y?.saved), kept: pair(x?.kept, y?.kept) });
      return Object.keys(m).length ? [{ month, ...m }] : [];
    }),
  };
}

/** What a change made in steps did as a whole: from before the first step to after the last. Money that ended where it began is left out. `isNew`: every payment the first steps added, listed or not. */
export function mergeEffects(a: Effect, b: Effect, isNew: ReadonlySet<string>): Effect {
  const later = new Map(b.payments.map((p) => [p.id, p.now]));
  const first = new Map(a.payments.map((p) => [p.id, p]));
  type Pair = { was: number; now: number };
  const join = (x?: Pair, y?: Pair) => ((p) => (p && toCents(p.was) !== toCents(p.now) ? p : undefined))(x && y ? { was: x.was, now: y.now } : (x ?? y));
  const [balances, months] = [new Map(a.balances.map((x) => [x.name, x])), new Map(a.months.map((x) => [x.month, x]))];
  for (const y of b.balances) balances.set(y.name, { name: y.name, was: balances.get(y.name)?.was ?? y.was, now: y.now });
  for (const y of b.months) {
    const x = months.get(y.month);
    const m = { month: y.month, spent: join(x?.spent, y.spent), income: join(x?.income, y.income), saved: join(x?.saved, y.saved), kept: join(x?.kept, y.kept) };
    months.set(y.month, Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as Effect["months"][number]);
  }
  const answers = new Map((a.answers ?? []).map((x) => [`${x.about} ${x.id}`, x]));
  for (const y of b.answers ?? []) answers.set(`${y.about} ${y.id}`, { ...y, was: (answers.get(`${y.about} ${y.id}`) ?? y).was });
  const answered = [...answers.values()].filter((x) => x.was !== x.now);
  return {
    ...(answered.length ? { answers: answered } : {}),
    payments: [...a.payments.filter((p) => !later.has(p.id)), ...b.payments.filter((p) => !isNew.has(p.id)).map((p) => ({ ...p, was: { ...p.was, ...first.get(p.id)?.was }, now: { ...first.get(p.id)?.now, ...p.now } }))],
    added: [...a.added.map((p) => { const n = later.get(p.id); return n ? { ...p, kind: n.kind === undefined ? p.kind : n.kind, category: n.category === undefined ? p.category : n.category, yours: n.yours ?? p.yours } : p; }), ...b.added],
    removed: [...a.removed, ...b.removed],
    balances: [...balances.values()].filter((x) => toCents(x.was) !== toCents(x.now)),
    months: [...months.values()].filter((m) => Object.keys(m).length > 1).sort((x, y) => (x.month < y.month ? -1 : 1)),
    ...(a.more || b.more ? { more: (a.more ?? 0) + (b.more ?? 0) } : {}),
  };
}
