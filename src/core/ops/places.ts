/** Money that is with other people: who has it, what is behind it, and the one question a month about what nothing explains. */
import { about, homeCurrency } from "../currency";
import { cancelled } from "../places/came-back";
import { debtJudgment } from "../debts";
import { setRow } from "../row-change";
import { evenPlan } from "../places/even";
import { answerOn, messageOf, openBy, PLACE, readAll, readLines, type Even, type Said } from "../places/read";
import { RETURNED, RETURNS, returnQuestions, type Returned, type ReturnedSaid, type ReturnQuestion } from "../places/returned";
import type { Line, Part } from "../places/places";
import { bankPeople, notAPerson, withPeople } from "../everyone";
import type { Fact } from "../project";
import { fromCents, toCents } from "../util";
import { bankNotesOf, judge, undoBatch, type Ledger, type Loaded } from "../view";

/** Differences under about this many euros are not worth a question. */
const ASK_FROM = 20;
/** The day a "leave it for now" is asked again is the next month's close. */
export const LATER = "asked";

export interface PersonEntry {
  id: string;
  date: string;
  name: string;
  /** Above 0: they have more of your money. 0 when it doesn't stay with them. */
  amount: number;
  /** Your part of the payment. Below 0: it left your account. */
  line: number;
  /** What it counts as, when it doesn't stay with them. */
  as: { category: string | null; income: boolean } | null;
  /** The payment as the bank wrote it, when that is another currency; the sign as in `line`. */
  paid: { amount: number; currency: string } | null;
  message: string | null;
  /** You answered what this one was; "unsaid" takes that off. */
  answered: boolean;
  /** What says so; null while nothing does. */
  why: Part["why"] | "written" | null;
  /** You called it even: `undo` with this takes all of that back. */
  even?: string;
}

export interface PersonMoney {
  who: string;
  /** Their id in the list of people; null only for a cost split with someone nobody named. */
  personId: string | null;
  /** Above 0: they have money of yours. Below 0: you have theirs. */
  amount: number;
  /** What is left is too little for a question: `even` closes it. */
  small: boolean;
  /** What `even` would count that as. A cost you split keeps its `category`; else you choose one. Missing: no payment is behind it, so it is only cleared. */
  even?: { as: "spent" | "earned"; category?: string | null };
  entries: PersonEntry[];
}

export interface PlaceQuestion {
  who: string;
  /**
   * `who` is a card or shop credit you paid off by more than tally knows you bought with it. "mine": an older debt.
   * "spent": things no bill shows; only `amount` counts, not the whole repayment.
   */
  card?: true;
  /** The difference nothing explains. Above 0: you gave more than you got. */
  amount: number;
  ids: string[];
  from: string;
  to: string;
}

export interface PlacesView {
  /** Above 0: others have money of yours. */
  total: number;
  people: PersonMoney[];
  questions: PlaceQuestion[];
  /** Money that went and came back: a mistake, a loan, or a cost paid back? Answer with `returned`. */
  returned: ReturnQuestion[];
  /** Two names whose open payments all cancel out: probably one person. */
  same: { a: string; b: string }[];
}

/** "later" asks again next month; "unsaid" takes an earlier answer off. */
export type PlaceAnswer = { as: "spent"; category: string } | { as: "earned"; category: string } | { as: "owed" } | { as: "mine" } | { as: "with"; personId: string } | { as: "later" } | { as: "unsaid" };

const saidOf = (a: Exclude<PlaceAnswer, { as: "later" }>): Said | null => {
  if (a.as === "unsaid") return null;
  if (a.as === "mine") return { in: "mine" };
  if (a.as === "owed") return { in: "with" };
  if (a.as === "with") return { in: "with", personId: a.personId };
  return { in: "outside", category: a.category, ...(a.as === "earned" ? { income: true } : {}) };
};

const byAmount = (a: { amount: number }, b: { amount: number }) => Math.abs(b.amount) - Math.abs(a.amount);

export function placesOf(l: Loaded, today: string): PlacesView {
  const { lines, rounds } = readAll(l);
  const least = about(ASK_FROM, homeCurrency(l.things));
  const people = everyone(l, lines, least);
  const month = today.slice(0, 7);
  const due = (x: Line) => x.date.slice(0, 7) < month && !(l.current("fact", x.id, LATER)?.value >= month);
  const waits = (x: Line) => !x.parts[0]!.why && due(x);
  const questions: PlaceQuestion[] = [...openBy(lines)].flatMap(([who, all]) => {
    const list = all.filter(waits).sort((a, b) => a.date.localeCompare(b.date));
    const amount = fromCents(-list.reduce((s, x) => s + x.cents, 0));
    return Math.abs(amount) >= least ? [{ who, amount, ids: list.map((x) => x.id), from: list[0]!.date, to: list.at(-1)!.date }] : [];
  });
  for (const lender of new Set(lines.flatMap((x) => x.unseen?.lender ?? []))) {
    const list = lines.filter((x) => x.unseen?.lender === lender && due(x)).sort((a, b) => a.date.localeCompare(b.date));
    const amount = fromCents(-list.reduce((s, x) => s + x.unseen!.cents, 0));
    if (amount >= least) questions.push({ who: lender, card: true, amount, ids: list.map((x) => x.id), from: list[0]!.date, to: list.at(-1)!.date });
  }
  questions.sort(byAmount);
  const same = sameNames(lines, least);
  // Two names that may be one person are one question: the answer to the bigger settles the other, or brings it up next.
  const first = questions.filter((q, i) => !questions.slice(0, i).some((x) => same.some((s) => (s.a === q.who && s.b === x.who) || (s.b === q.who && s.a === x.who))));
  return { total: fromCents(people.reduce((s, p) => s + Math.round(p.amount * 100), 0)), people, questions: first, returned: returnQuestions(rounds), same };
}

function everyone(l: Loaded, lines: Line[], least: number): PersonMoney[] {
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  const names = new Map(l.rows.map((t) => [t.id, t.name]));
  const notes = bankNotesOf(l);
  const out = new Map<string, PersonMoney>();
  const ids = new Map([...bankPeople(l), ...l.people].map((p) => [p.name, p.id]));
  const of = (who: string) => out.get(who) ?? out.set(who, { who, personId: ids.get(who) ?? null, amount: 0, small: false, entries: [] }).get(who)!;
  for (const x of lines) {
    const common = { id: x.id, date: x.date, name: names.get(x.id) ?? "", line: fromCents(x.cents), paid: paidIn(x, facts.get(x.id)), message: messageOf(notes(x.id)), answered: !!x.answered, ...evenOn(l, x) };
    let there = false;
    for (const p of x.parts) {
      if (p.place.in !== "with") continue;
      there ||= p.place.who === x.who;
      of(p.place.who).entries.push({ ...common, amount: fromCents(-p.cents), as: null, why: p.why ?? null });
    }
    if (!x.who || there) continue;
    // What counts as spent, earned or your own is still part of the history between you.
    const { place, why } = x.parts.find((p) => p.place.in === "outside") ?? x.parts[0]!;
    of(x.who).entries.push({ ...common, amount: 0, as: place.in === "outside" ? { category: place.category, income: !!place.income } : null, why: why ?? null });
  }
  // What you wrote down without a payment, and what you let go.
  for (const d of l.debts)
    // On a payment, what you let go is off their part of it already.
    if (d.kind === "manual" || (d.kind === "forgiven" && !d.txnId)) of(l.people.find((p) => p.id === d.personId)?.name ?? "?").entries.push({ id: d.id, date: d.date, name: d.note || d.name, amount: d.amount, line: -d.amount, as: null, paid: null, message: null, answered: false, why: d.kind === "forgiven" ? "even" : "written" });
  for (const p of out.values()) {
    p.amount = fromCents(p.entries.reduce((s, e) => s + Math.round(e.amount * 100), 0));
    p.small = !!p.personId && Math.abs(p.amount) >= 0.5 && Math.abs(p.amount) < least;
    const on = p.small && evenPlan(l, lines, { name: p.who, id: p.personId! }, Math.round(p.amount * 100)).on;
    if (on) p.even = { as: p.amount > 0 ? "spent" : "earned", ...(on.split ? { category: on.category } : {}) };
    p.entries.sort((a, b) => b.date.localeCompare(a.date));
  }
  // A shop's refund or a red packet names nobody; with money of yours, it is listed whatever it is.
  const told = new Set(l.people.map((p) => p.name));
  const last = (p: PersonMoney) => p.entries[0]?.date ?? "";
  const settled = (p: PersonMoney) => !Math.round(p.amount);
  return [...out.values()]
    .filter((p) => p.amount || told.has(p.who) || !notAPerson(p.who))
    .sort((a, b) => +settled(a) - +settled(b) || (settled(a) ? last(b).localeCompare(last(a)) : byAmount(a, b)));
}

/** The answer that called a line even, when it is one. */
const evenAnswer = (l: Pick<Loaded, "current">, id: string) => {
  const v = answerOn(l, id);
  return v && "even" in v ? v : null;
};
const evenOn = (l: Loaded, x: Line) => {
  const v = evenAnswer(l, x.id);
  return v ? { even: v.batch } : {};
};

const paidIn = (x: Line, f: Fact | undefined) => (f && f.data.origCurrency && x.paid.currency !== f.currency ? { amount: fromCents(x.paid.cents), currency: x.paid.currency } : null);

function sameNames(lines: Line[], least: number): PlacesView["same"] {
  const open = [...openBy(lines)].map(([who, list]) => ({ who, list: list.filter((x) => !x.parts[0]!.why && Math.abs(x.cents) >= least * 100) })).filter((x) => x.list.length);
  return open.flatMap((a, i) =>
    open.slice(i + 1).flatMap((b) => {
      // All of it, on both sides: one equal amount among many is only chance.
      const both = cancelled([...a.list, ...b.list]).flat().length === a.list.length + b.list.length;
      const [x, y] = [a.who, b.who].sort() as [string, string];
      return both ? [{ a: x, b: y }] : [];
    }),
  );
}

export function placeOps(io: Ledger, today: () => Promise<string>) {
  return {
    /** Who has money of yours (or you of theirs), and what to ask at the close of last month: one difference for each person. */
    list: async () => placesOf(await io.load(), await today()),
    /** Says what these payments with a person were. `batch` undoes it. */
    async answer(ids: string[], a: PlaceAnswer): Promise<{ batch: string }> {
      const l = await withPeople(io, a.as === "with" ? [a.personId] : []);
      const rows = new Map(l.rows.map((r) => [r.id, r]));
      if (!ids.length || ids.some((id) => !rows.has(id))) throw new Error("No such payment.");
      if ((a.as === "spent" || a.as === "earned") && !a.category) throw new Error("Choose a category.");
      if (a.as === "with" && !l.people.some((p) => p.id === a.personId)) throw new Error("No such person.");
      if (ids.some((id) => evenAnswer(l, id))) throw new Error("You called it even; take that back first.");
      const batch = crypto.randomUUID();
      const thisMonth = (await today()).slice(0, 7);
      const cards = new Set(a.as === "spent" ? readLines(l).filter((x) => x.unseen).map((x) => x.id) : []);
      const said = a.as === "later" ? null : saidOf(a);
      const field = (id: string) => (a.as === "later" ? { field: LATER, value: thisMonth } : { field: PLACE, value: cards.has(id) ? { ...said, unseen: true } : said });
      // An answer settles a payment that waited for one.
      const settled = a.as === "later" || a.as === "unsaid" ? [] : ids.filter((id) => rows.get(id)!.needsReview);
      await io.write([...ids.map((id) => judge({ id, ...field(id), by: "you", batch })), ...settled.map((id) => judge({ id, field: "review", value: null, by: "you", batch }))]);
      return { batch };
    },
    /**
     * Why money came back (`id`: PlacesView.returned). "mistake": it was never anyone else's. "loan": it was with them
     * in between. "payback": the first payment was a real cost, and this takes it off. `batch` undoes it.
     */
    async returned(id: string, was: Returned): Promise<{ batch: string }> {
      if (!RETURNS.includes(was)) throw new Error("was must be mistake, loan or payback.");
      const l = await io.load();
      const r = readAll(l).rounds.find((x) => x.back.id === id);
      if (!r) throw new Error("No such question.");
      if (r.joint && was === "loan") throw new Error("Money through the joint account is a mistake or a payback.");
      const batch = crypto.randomUUID();
      const say = (on: string, field: string, value: unknown) => judge({ id: on, field, value, by: "you", batch });
      const settled = [r.first, r.back].filter((t) => t.needsReview);
      await io.write([say(id, RETURNED, { was, first: r.first.id } satisfies ReturnedSaid), ...settled.map((t) => say(t.id, "review", null))]);
      return { batch };
    },
    /**
     * You and this person are even: the little that is left (`small`) counts as spent when they still had it, as earned
     * when you did, in `category`, on the payment it was part of (PersonMoney.even). It closes the payments behind it, so
     * what comes later starts from nothing. `batch` undoes it.
     */
    async even(personId: string, o: { category?: string | null } = {}): Promise<{ batch: string }> {
      const l = await withPeople(io, [personId]);
      const p = placesOf(l, await today()).people.find((x) => x.personId === personId);
      if (!p) throw new Error("No such person.");
      if (!p.small) throw new Error("Only a small difference can be called even.");
      const left = Math.round(p.amount * 100);
      const { open, on } = evenPlan(l, readLines(l), { name: p.who, id: personId }, left);
      const category = o.category?.trim();
      if (on && !on.split && !category) throw new Error("Choose a category.");
      const batch = crypto.randomUUID();
      const say = (id: string, v: Pick<Even, "in" | "left" | "category">) => judge({ id, field: PLACE, value: { ...v, even: true, personId, batch } satisfies Even, by: "you", batch });
      const letGo = (cents: number, txn?: string) => debtJudgment(personId, { kind: "forgiven", amount: fromCents(-cents), ...(txn ? { txn } : { note: "Called even" }) }, "you", batch);
      const counts = { left: -left, category };
      const onOpen = !!on && open.includes(on.line);
      const changes = open.map((x) => say(x.id, { in: "mine", ...(x === on?.line ? counts : {}) }));
      if (on && !onOpen) {
        const t = l.rows.find((r) => r.id === on.line.id)!;
        changes.push(letGo(left, t.id), ...(on.split ? setRow(l, t, { share: Math.min(1, t.share + left / Math.abs(toCents(t.amountHome!))) }, "you", { batch }) : [say(t.id, { in: "with", ...counts })]));
      }
      // What the open payments don't explain is left over from costs you split.
      const rest = open.reduce((s, x) => s + x.cents, 0) + (on && !onOpen ? 0 : left);
      if (rest) changes.push(letGo(rest));
      await io.write(changes);
      return { batch };
    },
    /** Takes an answer back. */
    async undo(batch: string) {
      const l = await io.load();
      if (!l.core.judgments.some((j) => j.batch === batch && (j.field === PLACE || j.field === LATER || j.field === RETURNED || (j.field === "debt" && j.value?.kind === "forgiven")) && !j.undone)) throw new Error("No such answer.");
      // Renaming its category wrote it down again.
      const again = l.core.facts.filter((f) => evenAnswer(l, f.id)?.batch === batch && l.current("fact", f.id, PLACE)!.batch !== batch);
      await io.write([undoBatch(batch), ...again.map((f) => judge({ id: f.id, field: PLACE, value: null, by: "you" }))]);
    },
  };
}
