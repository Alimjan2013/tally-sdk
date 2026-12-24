/** Money that is with other people: who has it, what is behind it, and the one question a month about what nothing explains. */
import { about, homeCurrency } from "../currency";
import { cancelled } from "../places/came-back";
import { openBy, PLACE, readLines, type Said } from "../places/read";
import { totals, type Line, type Part } from "../places/places";
import type { Fact } from "../project";
import { fromCents } from "../util";
import { bankNotesOf, judge, undoBatch, type Ledger, type Loaded } from "../view";
import { messageOf } from "../places/read";

/** Differences under about this many euros are not worth a question. */
const ASK_FROM = 20;
/** The day a "leave it for now" is asked again is the next month's close. */
const LATER = "asked";

export interface PersonEntry {
  id: string;
  date: string;
  name: string;
  /** Above 0: they have more of your money. */
  amount: number;
  /** As the bank wrote it, when that is another currency. */
  paid: { amount: number; currency: string } | null;
  message: string | null;
  /** What says so; null while nothing does. */
  why: Part["why"] | "written" | null;
}

export interface PersonMoney {
  /** Their name, or the bank's name for someone you haven't told tally about. */
  who: string;
  personId: string | null;
  /** Above 0: they have money of yours. Below 0: you have theirs. */
  amount: number;
  entries: PersonEntry[];
}

export interface PlaceQuestion {
  who: string;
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
  /** Two names whose payments cancel out: probably one person. */
  same: { a: string; b: string }[];
}

export type PlaceAnswer = { as: "spent"; category: string } | { as: "earned"; category: string } | { as: "owed" } | { as: "mine" } | { as: "with"; personId: string } | { as: "later" };

const saidOf = (a: Exclude<PlaceAnswer, { as: "later" }>): Said => {
  if (a.as === "mine") return { in: "mine" };
  if (a.as === "owed") return { in: "with" };
  if (a.as === "with") return { in: "with", personId: a.personId };
  return { in: "outside", category: a.category, ...(a.as === "earned" ? { income: true } : {}) };
};

const byAmount = (a: { amount: number }, b: { amount: number }) => Math.abs(b.amount) - Math.abs(a.amount);

export function placesOf(l: Loaded, today: string): PlacesView {
  const lines = readLines(l);
  const people = everyone(l, lines);
  const month = today.slice(0, 7);
  const least = about(ASK_FROM, homeCurrency(l.things));
  const waits = (x: Line) => !x.parts[0]!.why && x.date.slice(0, 7) < month && !(l.current("fact", x.id, LATER)?.value >= month);
  const questions = [...openBy(lines)].flatMap(([who, all]) => {
    const list = all.filter(waits).sort((a, b) => a.date.localeCompare(b.date));
    const amount = fromCents(-list.reduce((s, x) => s + x.cents, 0));
    return Math.abs(amount) >= least ? [{ who, amount, ids: list.map((x) => x.id), from: list[0]!.date, to: list.at(-1)!.date }] : [];
  });
  return { total: fromCents(people.reduce((s, p) => s + Math.round(p.amount * 100), 0)), people, questions: questions.sort(byAmount), same: sameNames(lines, least) };
}

function everyone(l: Loaded, lines: Line[]): PersonMoney[] {
  const facts = new Map(l.core.facts.map((f) => [f.id, f]));
  const names = new Map(l.rows.map((t) => [t.id, t.name]));
  const notes = bankNotesOf(l);
  const out = new Map<string, PersonMoney>();
  const of = (who: string) => out.get(who) ?? out.set(who, { who, personId: l.people.find((p) => p.name === who)?.id ?? null, amount: 0, entries: [] }).get(who)!;
  for (const x of lines)
    for (const p of x.parts)
      if (p.place.in === "with") of(p.place.who).entries.push({ id: x.id, date: x.date, name: names.get(x.id) ?? "", amount: fromCents(-p.cents), paid: paidIn(x, facts.get(x.id)), message: messageOf(notes(x.id)), why: p.why ?? null });
  // What you wrote down without a payment, and what you let go.
  for (const d of l.debts)
    if (d.kind === "manual" || d.kind === "forgiven") of(l.people.find((p) => p.id === d.personId)?.name ?? "?").entries.push({ id: d.id, date: d.date, name: d.note || d.name, amount: d.amount, paid: null, message: null, why: "written" });
  for (const p of out.values()) {
    p.amount = fromCents(p.entries.reduce((s, e) => s + Math.round(e.amount * 100), 0));
    p.entries.sort((a, b) => b.date.localeCompare(a.date));
  }
  return [...out.values()].sort(byAmount);
}

const paidIn = (x: Line, f: Fact | undefined) => (f && f.data.origCurrency && x.paid.currency !== f.currency ? { amount: fromCents(-x.paid.cents), currency: x.paid.currency } : null);

function sameNames(lines: Line[], least: number): PlacesView["same"] {
  const open = [...openBy(lines)].map(([who, list]) => ({ who, list: list.filter((x) => !x.parts[0]!.why && Math.abs(x.cents) >= least * 100) })).filter((x) => x.list.length);
  return open.flatMap((a, i) =>
    open.slice(i + 1).flatMap((b) => {
      const mine = new Set(a.list.map((x) => x.id));
      const both = cancelled([...a.list, ...b.list]).some((g) => g.some((id) => mine.has(id)) && g.some((id) => !mine.has(id)));
      return both ? [{ a: a.who, b: b.who }] : [];
    }),
  );
}

export function placeOps(io: Ledger, today: () => Promise<string>) {
  return {
    /** Who has money of yours (or you of theirs), and what to ask at the close of last month: one difference for each person. */
    list: async () => placesOf(await io.load(), await today()),
    /** What each month comes to when money nobody explained isn't counted as spent. */
    async months() {
      const lines = readLines(await io.load());
      return [...new Set(lines.map((x) => x.date.slice(0, 7)))].sort().map((month) => {
        const t = totals(lines.filter((x) => x.date.startsWith(month)));
        return { month, earned: fromCents(t.earned), spent: fromCents(t.spent) };
      });
    },
    /** Says what these payments with a person were. `batch` undoes it. */
    async answer(ids: string[], a: PlaceAnswer): Promise<{ batch: string }> {
      const l = await io.load();
      const rows = new Set(l.rows.map((r) => r.id));
      if (!ids.length || ids.some((id) => !rows.has(id))) throw new Error("No such payment.");
      if ((a.as === "spent" || a.as === "earned") && !a.category) throw new Error("Choose a category.");
      if (a.as === "with" && !l.people.some((p) => p.id === a.personId)) throw new Error("No such person.");
      const batch = crypto.randomUUID();
      const field = a.as === "later" ? { field: LATER, value: (await today()).slice(0, 7) } : { field: PLACE, value: saidOf(a) };
      await io.write(ids.map((id) => judge({ id, ...field, by: "you", batch })));
      return { batch };
    },
    /** Takes an answer back. */
    async undo(batch: string) {
      const l = await io.load();
      if (!l.core.judgments.some((j) => j.batch === batch && (j.field === PLACE || j.field === LATER) && !j.undone)) throw new Error("No such answer.");
      await io.write([undoBatch(batch)]);
    },
  };
}
