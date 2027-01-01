/**
 * What must hold whatever happens, tried on random made-up payments instead of on examples somebody thought of.
 * A failure prints the smallest case it could find, and a seed. To look for more than CI does:
 *
 *   ALWAYS_RUNS=2000 ALWAYS_SEED=$RANDOM bunx vitest run --project sdk test/always.test.ts
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Tally } from "../src/index";
import { addDays } from "../src/core/util";
import { FRIEND, home, importable, ME, PARTNER, sums, US, type Account, type Line } from "./helpers/life";

const RUNS = Number(process.env.ALWAYS_RUNS ?? 40);
const SEED = Number(process.env.ALWAYS_SEED ?? 20260101);
const always = (name: string, fn: () => Promise<void>) => it(name, fn, 60_000 + RUNS * 200);
const check = <T>(p: fc.Property<T>) => fc.assert(p, { numRuns: RUNS, seed: SEED });

const FIRST = "2026-09-01";
const LAST = "2026-12-31";
const day = fc.integer({ min: 0, max: 80 }).map((n) => addDays(FIRST, n));
/** Mostly round: equal amounts are what makes one payment look like another. */
const amount = fc.oneof(fc.constantFrom(10, 50, 100, 250), fc.integer({ min: 1, max: 90_000 }).map((c) => c / 100));
/** Smaller amounts that come back days later are not worth a question to tally, and stay as they were filed. */
const large = amount.filter((a) => a >= 20);
const own = fc.constantFrom<Account>("Main", "Spare", "Vault");

const SHOPS = ["Chair shop", "Corner grocer", "Side cafe", "Gadget World"];
const bought = fc.record({ account: fc.constantFrom<Account>("Main", "Spare", "Joint"), date: day, name: fc.constantFrom(...SHOPS), amount: amount.map((a) => -a) });
const salary = fc.record({ account: fc.constant<Account>("Main"), date: day, name: fc.constant("Example Employer"), amount });
const topUp = fc.tuple(day, amount).map(([date, a]) => between("Main", "Joint", date, a));
const moved = fc.tuple(day, amount, fc.constantFrom<[Account, Account]>(["Main", "Spare"], ["Main", "Vault"], ["Vault", "Main"])).map(([date, a, [from, to]]) => between(from, to, date, a));
const fromPartner = fc.record({ account: fc.constant<Account>("Joint"), date: day, name: fc.constant(`From ${PARTNER}`), amount });
const friend = fc.record({ account: fc.constant<Account>("Main"), date: day, name: fc.constantFrom(`To ${FRIEND}`, `From ${FRIEND}`), amount }).map((l) => ({ ...l, amount: l.name.startsWith("To") ? -l.amount : l.amount }));
const paidBack = fc.tuple(day, amount, fc.integer({ min: 0, max: 3 })).map(([date, a, later]): Line[] => [{ account: "Main", date, name: "Chair shop", amount: -a }, ...between("Joint", "Main", addDays(date, later), a)]);

/** Both sides of a transfer between two accounts of Matti's. */
function between(from: Account, to: Account, date: string, a: number): Line[] {
  const who = from === "Joint" || to === "Joint";
  return [
    { account: from, date, name: `To ${from === "Joint" || !who ? ME : US}`, amount: -a },
    { account: to, date, name: `From ${to === "Joint" || !who ? ME : US}`, amount: a },
  ];
}
/** An ordinary few months. Every line gets its own id, so the same one in two syncs is the same one. */
const numbered = (prefix: string, lines: Line[]) => lines.map((l, i) => ({ ...l, id: `${prefix}${i}` }));
const kinds = [bought, bought, salary, topUp, moved, fromPartner, friend] as const;
const life = fc.array(fc.oneof(...kinds, paidBack), { maxLength: 12 }).map((x) => numbered("life-", x.flat()));
/** The same, but the joint account never pays Matti back. */
const noPaybacks = fc.array(fc.oneof(...kinds), { maxLength: 12 }).map((x) => numbered("life-", x.flat()));
/** The same without money from or to anyone but shops, an employer and yourself. */
const simple = fc.array(fc.oneof(bought, salary, moved), { maxLength: 10 }).map((x) => numbered("life-", x.flat()));

const after = async (...syncs: Line[][]) => {
  const h = await home(LAST);
  for (const s of syncs) await h.sync(importable(s));
  return h;
};
const months = async (tally: Tally) =>
  (await tally.report()).months.map((m) => [m.month, m.spending, m.income, m.saved, m.laidOut, m.waiting]).filter(([, ...n]) => n.some(Boolean));
/** What is decided about every line, by the bank's own id. */
const rows = async (tally: Tally) => {
  const ext = new Map((await tally.store.load()).facts.map((f) => [f.id, f.externalId]));
  return Object.fromEntries((await tally.rows.list()).map((r) => [String(ext.get(r.id)), { kind: r.kind, category: r.category, to: r.to ?? null, share: r.share, review: r.needsReview, matched: r.matched }] as const).sort(([a], [b]) => a.localeCompare(b)));
};
const idOf = async (tally: Tally, external: string) => (await tally.store.load()).facts.find((f) => f.externalId === external)!.id;

describe("money that goes round and ends where it began costs nothing", () => {
  const trip = (stop: fc.Arbitrary<Account>) =>
    fc.tuple(day, amount, fc.array(fc.tuple(stop, fc.integer({ min: 0, max: 9 })), { minLength: 1, maxLength: 3 })).map(([start, a, stops]) => {
      let [at, date] = ["Main" as Account, start];
      const out: Line[] = [];
      for (const [next, wait] of [...stops, ["Main", 2] as const]) {
        if (next === at) continue;
        out.push(...between(at, next, date, a));
        [at, date] = [next, addDays(date, wait)];
      }
      return numbered("round-", out);
    });

  always("between accounts of your own", () =>
    check(fc.asyncProperty(simple, trip(own), async (lines, round) => {
      expect(await months((await after([...lines, ...round])).tally)).toEqual(await months((await after(lines)).tally));
    })));

  always("through the joint account, unless you had bought something for just that", () =>
    check(fc.asyncProperty(simple, day, large, fc.integer({ min: 0, max: 9 }), async (all, date, a, wait) => {
      const lines = all.filter((l) => Math.abs(l.amount + a) > 0.05);
      const round = numbered("round-", [...between("Main", "Joint", date, a), ...between("Joint", "Main", addDays(date, wait), a)]);
      expect(await months((await after([...lines, ...round])).tally)).toEqual(await months((await after(lines)).tally));
    })));

  always("through a friend", () =>
    check(fc.asyncProperty(simple, day, large, fc.integer({ min: 0, max: 9 }), fc.boolean(), async (lines, date, a, wait, mineFirst) => {
      const way = (d: string, out: boolean): Line => ({ account: "Main", date: d, name: `${out ? "To" : "From"} ${FRIEND}`, amount: out ? -a : a });
      const round = numbered("round-", [way(date, mineFirst), way(addDays(date, wait), !mineFirst)]);
      const [with_, without] = [await sums((await after([...lines, ...round])).tally), await sums((await after(lines)).tally)];
      expect(with_).toEqual(without);
    })));
});

describe("what a shop gives back", () => {
  const cost = amount.filter((a) => a >= 20);
  const part = fc.integer({ min: 1, max: 100 });

  always("on a cost you split takes off your part and your friend's, together just what came back", () =>
    check(fc.asyncProperty(day, cost, part, fc.integer({ min: 1, max: 4 }), fc.boolean(), async (date, a, percent, parts, joint) => {
      const back = Math.max(1, Math.round(a * percent)) / 100;
      const account = joint ? "Joint" : "Main";
      const lines = numbered("life-", [{ account, date, name: "Side cafe", amount: -a }, { account, date: addDays(date, 9), name: "Side cafe", amount: back }]);
      const h = await after(lines.slice(0, 1));
      await h.tally.debts.split(await idOf(h.tally, "life-0"), { people: [{ personId: h.friend, weight: parts }], myWeight: joint ? 2 : 1 });
      await h.sync(importable(lines));
      const { spent } = await sums(h.tally);
      const owed = (await h.tally.debts.balances())[0]?.owes ?? 0;
      const mine = joint ? 0.5 : 1;
      expect(Math.abs(spent / mine + owed - (a - back))).toBeLessThan(0.03);
      const theirs = ((a - back) * parts) / (parts + (joint ? 2 : 1));
      expect(Math.abs(owed - theirs)).toBeLessThan(0.02);
    })));

  always("without a payment to that shop on the same account changes no total until you answer", () =>
    check(fc.asyncProperty(simple, day, large, own, async (lines, date, a, account) => {
      const got = numbered("back-", [{ account, date, name: "Nowhere shop", amount: a }]);
      const { waiting: _, ...with_ } = await sums((await after([...lines, ...got])).tally);
      const { waiting: __, ...without } = await sums((await after(lines)).tally);
      expect(with_).toEqual(without);
    })));
});

describe("when and how often tally syncs doesn't matter", () => {
  always("each line in any sync, in any order, or all at once", () =>
    check(fc.asyncProperty(noPaybacks, fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 40, maxLength: 40 }), async (lines, when) => {
      const syncs = [0, 1, 2, 3].map((n) => lines.filter((_, i) => when[i % when.length] === n));
      const [bits, once] = [(await after(...syncs)).tally, (await after(lines)).tally];
      // Which of two equal lines is the other side can differ.
      const filed = async (t: Tally) => Object.entries(await rows(t)).map(([id, { kind, category, to, share }]) => [id, kind, category, to, share]);
      expect({ months: await months(bits), filed: await filed(bits) }).toEqual({ months: await months(once), filed: await filed(once) });
    })));

  always("a transfer isn't paired with your partner's top-up because its own other side comes a sync later", () =>
    check(fc.asyncProperty(day, amount, async (date, a) => {
      const lines = numbered("life-", [{ account: "Joint", date, name: `From ${PARTNER}`, amount: a }, ...between("Main", "Spare", addDays(date, 1), a)]);
      expect(await rows((await after(lines.slice(0, 2), lines.slice(2))).tally)).toEqual(await rows((await after(lines)).tally));
    })));

  always("what the joint account paid back counts once, also when your own bank is more than a week behind", () =>
    check(fc.asyncProperty(day, amount, async (date, a) => {
      const lines = numbered("life-", [{ account: "Main", date, name: "Chair shop", amount: -a }, ...between("Joint", "Main", date, a)]);
      expect(await months((await after(lines.slice(0, 2), lines.slice(2))).tally)).toEqual(await months((await after(lines)).tally));
    })));

  always("day by day as it happens, or all at once", () =>
    check(fc.asyncProperty(life, async (lines) => {
      const h = await home(FIRST);
      for (const d of [...new Set(lines.map((l) => l.date))].sort()) await h.sync(importable(lines.filter((l) => l.date === d)), d);
      await h.sync([], LAST);
      const once = (await after(lines)).tally;
      expect({ months: await months(h.tally), rows: await rows(h.tally) }).toEqual({ months: await months(once), rows: await rows(once) });
    })));

  always("the same file again changes nothing", () =>
    check(fc.asyncProperty(life, async (lines) => {
      const { tally, sync } = await after(lines);
      const was = [await months(tally), await rows(tally)];
      await sync(importable(lines));
      await sync([]);
      expect([await months(tally), await rows(tally)]).toEqual(was);
    })));
});

describe("what you say stays said", () => {
  const SAID = [{ kind: "Move", to: null }, { kind: "Spend", category: "Food" }, { kind: "Spend", category: "Food", share: 0.25 }, { kind: "Earn", category: "Salary" }] as const;
  const answered = fc.tuple(fc.nat(), fc.constantFrom(...SAID));

  always("through later syncs, whatever they bring", () =>
    check(fc.asyncProperty(life.filter((l) => l.length > 0), life, answered, async (lines, later, [n, said]) => {
      const { tally, sync } = await after(lines);
      const id = await idOf(tally, lines[n % lines.length]!.id);
      await tally.rows.update(id, { ...said, needsReview: false });
      const mine = async () => (({ kind, category, to, share, needsReview }) => ({ kind, category, to, share, needsReview }))((await tally.rows.get(id))!);
      const was = await mine();
      await sync([]);
      await sync(importable(later.map((l) => ({ ...l, id: `later-${l.id}` }))));
      expect(await mine()).toEqual(was);
    })));
});

describe("one payment changes only what it is about", () => {
  always("a purchase more is that much more spent, and no other line moves", () =>
    check(fc.asyncProperty(life, day, amount, async (lines, date, a) => {
      const was = (await after(lines)).tally;
      const now = (await after([...lines, { account: "Main", date, name: "Landlord", amount: -a, id: "more" }])).tally;
      const { more, ...rest } = await rows(now);
      expect(more).toMatchObject({ kind: "Spend", category: "Housing" });
      const [x, y] = [await sums(was), await sums(now)];
      expect({ ...y, spent: Math.round((y.spent - a) * 100) / 100 + 0 }).toEqual(x);
      expect(rest).toEqual(await rows(was));
    })));

  always("an import taken back leaves no trace", () =>
    check(fc.asyncProperty(life, life, async (lines, wrong) => {
      const { tally, sync } = await after(lines);
      const was = [await months(tally), await rows(tally)];
      const { ids } = await tally.import(importable(wrong.map((l) => ({ ...l, id: `wrong-${l.id}` }))));
      await tally.run();
      await tally.rows.remove(ids);
      await sync([]);
      expect([await months(tally), await rows(tally)]).toEqual(was);
    })));
});

describe("no money appears or goes missing", () => {
  const flow = (lines: Line[]) => Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100 + 0;

  always("earned − spent − saved − with others + waiting is what your own accounts gained", () =>
    check(fc.asyncProperty(fc.array(fc.oneof(bought, salary, moved, friend), { maxLength: 12 }), async (x) => {
      const lines = numbered("life-", x.flat()).filter((l) => l.account !== "Joint");
      const s = await sums((await after(lines)).tally);
      expect(Math.round((s.earned - s.spent - s.saved - s.withOthers + s.waiting) * 100) / 100 + 0).toBe(flow(lines));
    })));

  always("the categories of a month add up to what it spent", () =>
    check(fc.asyncProperty(life, async (lines) => {
      for (const m of (await (await after(lines)).tally.report()).months) {
        const cents = (n: number) => Math.round(n * 100);
        expect(m.byCategory.reduce((s, c) => s + cents(c.amount), 0) + cents(m.outsideCategories)).toBe(cents(m.spending));
      }
    })));
});

describe("what was bought and went back costs what you didn't get back", () => {
  always("in one piece or several, from a shop", () =>
    check(fc.asyncProperty(fc.constantFrom<Account>("Main", "Joint"), day, fc.array(fc.integer({ min: 1, max: 20_000 }), { minLength: 1, maxLength: 3 }), fc.integer({ min: 0, max: 20_000 }), async (account, date, backs, kept) => {
      const total = backs.reduce((a, b) => a + b, kept);
      const lines: Line[] = [{ account, date, name: "Chair shop", amount: -total / 100 }, ...backs.map((c, i): Line => ({ account, date: addDays(date, 3 + i), name: "Chair shop", amount: c / 100 }))];
      const { spent } = await sums((await after(lines)).tally);
      expect(Math.abs(spent - (kept / 100) * (account === "Joint" ? 0.5 : 1))).toBeLessThanOrEqual(0.005 * (backs.length + 1) + 1e-9);
    })));
});

describe("a cost split with a friend", () => {
  always("is your part, however they pay theirs back", () =>
    check(fc.asyncProperty(day, fc.integer({ min: 300, max: 90_000 }), fc.integer({ min: 1, max: 3 }), fc.array(fc.double({ min: 0.1, max: 0.9, noNaN: true }), { maxLength: 2 }), async (date, cents, weight, cuts) => {
      const h = await after([{ account: "Main", date, name: "Side cafe", amount: -cents / 100, id: "dinner" }]);
      await h.tally.debts.split(await idOf(h.tally, "dinner"), { people: [{ personId: h.friend, weight }], myWeight: 1 });
      const { spent } = await sums(h.tally);
      const owed = Math.round((await h.tally.debts.balances())[0]!.owes * 100);
      expect(Math.round(spent * 100) + owed).toBe(cents);
      const pieces: number[] = [];
      for (const c of cuts) pieces.push(Math.floor((owed - pieces.reduce((a, b) => a + b, 0)) * c));
      pieces.push(owed - pieces.reduce((a, b) => a + b, 0));
      await h.sync(importable(pieces.filter((p) => p > 0).map((p, i) => ({ account: "Main", date: addDays(date, 2 + i), name: `From ${FRIEND}`, amount: p / 100, id: `back-${i}` }))));
      expect([await sums(h.tally), (await h.tally.debts.balances())[0]!.owes]).toEqual([{ spent, earned: 0, saved: 0, withOthers: 0, waiting: 0 }, 0]);
    })));
});

describe("who keeps the joint account going", () => {
  const split = async (lines: Line[]) => {
    const h = await after(lines);
    const { you, partner, unknown, other, spent, months } = await h.tally.people.joint();
    return { you, partner, unknown, other, spent, months };
  };
  const change = (x: { you: number; partner: number; unknown: number; other: number; spent: number }) => Math.round((x.you + x.partner + x.unknown + x.other - x.spent) * 100) + 0;
  const nameless = fc.record({ account: fc.constant<Account>("Joint"), date: day, name: fc.constantFrom("Card top-up by *4444", "Card top-up by *5555", "Interest", `From ${FRIEND}`), amount });
  const toPartner = fc.record({ account: fc.constant<Account>("Joint"), date: day, name: fc.constant(`To ${PARTNER}`), amount: amount.map((a) => -a) });
  const shared = fc.array(fc.oneof(bought, topUp, fromPartner, nameless, toPartner, paidBack), { maxLength: 14 }).map((x) => numbered("life-", x.flat()));

  always("what went in less what went out is what its balance changed by, every month", () =>
    check(fc.asyncProperty(shared, async (lines) => {
      const got = await split(lines);
      const joint = lines.filter((l) => l.account === "Joint");
      const moved = (month: string) => joint.filter((l) => l.date.startsWith(month)).reduce((s, l) => s + Math.round(l.amount * 100), 0) + 0;
      expect(change(got)).toBe(moved(""));
      expect(got.months.map((m) => [m.month, change(m)])).toEqual(got.months.map((m) => [m.month, moved(m.month)]));
    })));

  always("money sent there by mistake changes none of it", () =>
    check(fc.asyncProperty(shared, day, fc.integer({ min: 1000, max: 9000 }), fc.boolean(), async (lines, date, a, mine) => {
      const round = mine ? [...between("Main", "Joint", date, a), ...between("Joint", "Main", date, a)] : [{ account: "Joint" as const, date, name: `From ${PARTNER}`, amount: a }, { account: "Joint" as const, date, name: `To ${PARTNER}`, amount: -a }];
      const [was, is] = [await split(lines), await split([...lines, ...numbered("round-", round)])];
      expect({ ...is, months: is.months.filter((m) => was.months.some((w) => w.month === m.month)) }).toEqual(was);
    })));
});
