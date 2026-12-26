import { describe, expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { cancelled } from "../src/core/places/came-back";
import { partsTotal, type Line } from "../src/core/places/places";
import { messageOf, readLines } from "../src/core/places/read";
import type { Debt } from "../src/core/debts";
import type { Person } from "../src/core/people";
import type { Txn } from "../src/core/report";
import type { Loaded } from "../src/core/view";
import { DEMO_ACCOUNTS } from "../src/core/demo";
import { unseen, type CreditLine } from "../src/core/places/credit";

interface Totals {
  earned: number;
  spent: number;
  /** What more is with others than before, by person. Below 0: they gave you more than you gave them. */
  withOthers: Map<string, number>;
  /** The part of it nothing explains yet, by person. */
  unexplained: Map<string, number>;
}

const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);

/** Where the money of these lines went. */
function totals(lines: Line[]): Totals {
  const t: Totals = { earned: 0, spent: 0, withOthers: new Map(), unexplained: new Map() };
  for (const l of lines) {
    expect(partsTotal(l.parts)).toBe(l.cents);
    for (const { cents, place, why } of l.parts) {
      if (place.in === "outside") place.income ? (t.earned += cents) : (t.spent -= cents);
      else if (place.in === "with") {
        add(t.withOthers, place.who, -cents);
        if (!why) add(t.unexplained, place.who, -cents);
      }
    }
  }
  return t;
}

const withRobin = (id: string, date: string, cents: number, paid: Line["paid"] = { cents, currency: "EUR" }): Line => ({
  id, date, cents, paid, parts: [{ cents, place: { in: "with", who: "Robin" } }],
});
const row = (id: string, date: string, amountHome: number, extra: Partial<Txn> = {}): Txn => ({
  id, date, name: id, account: "Everyday", amountHome, kind: "Spend", category: "Travel", share: 1, needsReview: false, notes: "", matched: false, ...extra,
});
const people: Person[] = [
  { id: "me", name: "Matti", relation: "me", aliases: ["Matti Example"], notes: "", archived: false },
  { id: "p", name: "Liisa", relation: "partner", aliases: ["Liisa Example"], notes: "", archived: false },
  { id: "r", name: "Robin", relation: "friend", aliases: [], notes: "", archived: false },
];
const debt = (personId: string, txnId: string, kind: Debt["kind"], amount: number): Debt => ({
  id: `${personId}-${txnId}`, personId, txnId, kind, amount, weight: 1, source: "you", note: "", date: "2026-03-01", name: "", rowAmount: null,
});
const loaded = (rows: Txn[], debts: Debt[] = []) => ({ rows, debts, people, things: DEMO_ACCOUNTS.map((a) => ({ id: a.name, type: "account", key: null, name: a.name, data: a, archived: false })), core: { facts: [], judgments: [] }, current: () => undefined }) as unknown as Loaded;
const sums = (l: Loaded) => {
  const t = totals(readLines(l));
  return { earned: t.earned, spent: t.spent, withOthers: Object.fromEntries([...t.withOthers].filter(([, c]) => c)) };
};

describe("money that went to someone and came back", () => {
  it("cancels the same amount there and back, the nearest first", () => {
    expect(cancelled([withRobin("a", "2026-03-01", -5000), withRobin("b", "2026-03-20", -5000), withRobin("c", "2026-03-22", 5000)])).toEqual([["b", "c"]]);
  });

  it("cancels several payments against one", () => {
    expect(cancelled([withRobin("a", "2026-03-01", -3000), withRobin("b", "2026-03-02", -2000), withRobin("c", "2026-03-05", 5000)])).toEqual([["a", "b", "c"]]);
  });

  it("compares what was paid, not what it was worth that day", () => {
    const dkk = (cents: number) => ({ cents, currency: "DKK" });
    expect(cancelled([withRobin("a", "2026-03-01", -1000, dkk(-7500)), withRobin("b", "2026-04-01", 1020, dkk(7500))])).toEqual([["a", "b"]]);
  });

  it("sees a swap of one currency for another within days, not months later", () => {
    const back = (date: string) => cancelled([withRobin("a", "2026-03-01", -10000), withRobin("b", date, 10100, { cents: 75000, currency: "DKK" })]);
    expect(back("2026-03-03")).toEqual([["a", "b"]]);
    expect(back("2026-05-03")).toEqual([]);
  });

  it("leaves different amounts alone", () => {
    expect(cancelled([withRobin("a", "2026-03-01", -5000), withRobin("b", "2026-03-02", 4000)])).toEqual([]);
  });
});

describe("where the money of a line went", () => {
  it("puts a split cost partly outside, partly with the person, and takes it back when they pay", () => {
    const hotel = row("Hotel", "2026-03-01", -90, { share: 2 / 3 });
    expect(sums(loaded([hotel], [debt("r", "Hotel", "split", 30)]))).toEqual({ earned: 0, spent: 6000, withOthers: { Robin: 3000 } });
    const back = row("Robin", "2026-03-04", 30, { kind: "Move", to: "person" });
    expect(sums(loaded([hotel, back], [debt("r", "Hotel", "split", 30), debt("r", "Robin", "repaid", -30)]))).toEqual({ earned: 0, spent: 6000, withOthers: {} });
  });

  it("keeps money nobody explained with the person, not in what you spent", () => {
    const l = loaded([row("Robin", "2026-03-01", -50, { kind: "Move", to: "person" })]);
    expect(sums(l)).toEqual({ earned: 0, spent: 0, withOthers: { Robin: 5000 } });
    expect(totals(readLines(l)).unexplained.get("Robin")).toBe(5000);
  });

  it("counts your half of a joint cost, and a cost of only the other owner as theirs", () => {
    const joint = { account: "Our Home" };
    expect(sums(loaded([row("Rent", "2026-03-01", -100, { ...joint, share: 0.5 })]))).toEqual({ earned: 0, spent: 5000, withOthers: {} });
    expect(sums(loaded([row("Card", "2026-03-01", -100, { ...joint, share: 0 })]))).toEqual({ earned: 0, spent: 0, withOthers: { Liisa: 5000 } });
  });

  it("takes half of a purchase you paid whole off once the joint account paid it back, and counts what tally can't see as it is filed", () => {
    const out = row("Matti Example", "2026-03-01", -40, { account: "Our Home", share: 0.5 });
    const shop = row("Shop", "2026-02-28", -40.03);
    expect(sums(loaded([out]))).toEqual({ earned: 0, spent: 2000, withOthers: {} });
    expect(sums(loaded([shop, out]))).toEqual({ earned: 0, spent: 2003, withOthers: {} });
    // Its own line on your account takes the whole purchase off already.
    const into = row("Liisa and Matti Example", "2026-03-01", 40);
    expect(sums(loaded([shop, { ...out, matched: true }, into]))).toEqual({ earned: 0, spent: 2003, withOthers: {} });
  });

  it("says nobody has the other owner's part of a purchase the joint account paid back", () => {
    const shop = (id: string, amount: number) => row(id, "2026-03-02", amount, { share: 0.5 });
    const back = row("Matti Example", "2026-03-01", -20.2, { account: "Our Home", kind: "Move", share: 0.5 });
    expect(sums(loaded([shop("Shop", -20.21), back]))).toEqual({ earned: 0, spent: 1010, withOthers: {} });
    // One transfer pays back one purchase, and only one of its amount.
    expect(sums(loaded([shop("Shop", -20.21), shop("Again", -20.21), back])).withOthers).toEqual({ "?": 1011 });
    expect(sums(loaded([shop("Shop", -30), back])).withOthers).toEqual({ "?": 1500 });
  });

  it("knows who has the rest of a cost when the bank names them", () => {
    expect(sums(loaded([row("Transfer to Liisa Example", "2026-03-01", -15, { share: 0.5 })])).withOthers).toEqual({ Liisa: 750 });
  });

  it("keeps the cent a split leaves over with you", () => {
    const l = loaded([row("Car", "2026-03-01", -100.01, { share: 0.25 })], [debt("r", "Car", "split", 25), debt("p", "Car", "split", 50)]);
    expect(sums(l)).toEqual({ earned: 0, spent: 2501, withOthers: { Robin: 2500, Liisa: 5000 } });
  });
});

describe("a card is someone you owe", () => {
  const card = (id: string, date: string, cents: number, billed = false): CreditLine => ({ id, date, cents, lender: "Card", billed });

  it("a repayment first pays off what you bought; the rest is for something tally can't see", () => {
    expect([...unseen([card("shoes", "2026-03-01", 4000), card("paid", "2026-03-20", -10000)])]).toEqual([["paid", { cents: 6000, lender: "Card" }]]);
  });

  it("isn't so where the card's own bill is in", () => {
    expect(unseen([card("paid", "2026-03-20", -10000), card("billed", "2026-03-25", 500, true)]).size).toBe(0);
  });

  it("is asked once, for each card and only the part tally can't see; until then it counts as nothing", async () => {
    const tally = createTally({ store: memoryStore(), today: () => "2026-12-02" });
    await tally.tell({ accounts: [{ name: "Wallet" }], rules: [{ id: "card", when: { name: "还款" }, then: { kind: "Move" } }, { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Food" } }] });
    const line = (importId: string, name: string, amount: number, notes: string, date = "2026-11-20") => ({ importId, account: "Wallet", date, name, amount, currency: "EUR", fee: 0, bankType: "", notes, origAmount: amount, origCurrency: "EUR" });
    await tally.import([line("a", "Noodles", -40, "江苏银行信用卡(0000)", "2026-11-02"), line("b", "江苏银行信用卡还款", -100, ""), line("c", "江苏银行信用卡还款", -30, "", "2026-12-01")]);
    await tally.run();
    const month = async () => {
      const m = (await tally.report("2026-11"))!;
      return [m.spending, m.byCategory.map((c) => [c.category, c.amount])];
    };
    const [q, ...more] = (await tally.places.list()).questions;
    expect([q, more]).toEqual([{ who: "江苏银行", card: true, amount: 60, ids: [expect.any(String)], from: "2026-11-20", to: "2026-11-20" }, []]);
    expect((await month())[0]).toBe(40);
    const { batch } = await tally.places.answer(q!.ids, { as: "spent", category: "Fun" });
    expect([await month(), (await tally.places.list()).questions]).toEqual([[100, [["Fun", 60], ["Food", 40]]], []]);
    await tally.places.undo(batch);
    await tally.places.answer(q!.ids, { as: "mine" });
    expect([(await month())[0], (await tally.places.list()).questions]).toEqual([40, []]);
  });
});

it("tells what a person wrote from what the app fills in", () => {
  expect(messageOf("转账备注:happy birthday · 微信")).toBe("happy birthday");
  expect(messageOf("转账备注:微信转账 · 微信 · 零钱")).toBeNull();
  expect(messageOf("")).toBeNull();
});

describe("the question at the close of a month", () => {
  async function start(today = "2026-12-22") {
    const tally = createTally({ store: memoryStore(), today: () => today });
    await tally.tell({ accounts: [{ name: "Main" }], rules: [{ id: "robin", when: { name: "robin|sam" }, then: { kind: "Move", to: "person" } }] });
    const add = async (date: string, name: string, amount: number) => (await tally.rows.add({ account: "Main", date, name, amount })).id;
    const ids = [await add("2026-10-05", "Robin", -80), await add("2026-11-05", "Robin", 30), await add("2026-12-05", "Robin", -500), await add("2026-11-07", "Sam", -5)];
    await tally.run();
    return { tally, ids, add };
  }
  const october = async (tally: ReturnType<typeof createTally>) => {
    const m = (await tally.report("2026-10"))!;
    return { earned: m.income, spent: m.spending };
  };

  it("asks one difference for each person, of the months that are over, and nothing small", async () => {
    const { tally, ids } = await start();
    const v = await tally.places.list();
    expect(v.questions).toEqual([{ who: "Robin", amount: 50, ids: ids.slice(0, 2), from: "2026-10-05", to: "2026-11-05" }]);
    expect(v.people.map((p) => [p.who, p.amount])).toEqual([["Robin", 550], ["Sam", 5]]);
    expect(v.total).toBe(555);
  });

  it("an answer counts from then on, and can be taken back", async () => {
    const { tally, ids } = await start();
    const asked = await tally.places.list();
    expect(await october(tally)).toEqual({ earned: 0, spent: 0 });
    const { batch } = await tally.places.answer(ids.slice(0, 2), { as: "spent", category: "Fun" });
    expect(await october(tally)).toEqual({ earned: 0, spent: 80 });
    const robin = (await tally.places.list()).people.find((p) => p.who === "Robin")!;
    expect(robin).toMatchObject({ amount: 500, entries: [{ amount: 500, as: null }, { amount: 0, line: 30, as: { category: "Fun", income: false } }, { amount: 0, line: -80, why: "said" }] });
    const { batch: off } = await tally.places.answer([ids[0]!], { as: "unsaid" });
    expect(await october(tally)).toEqual({ earned: 0, spent: 0 });
    await tally.places.undo(off);
    await tally.places.undo(batch);
    expect(await tally.places.list()).toEqual(asked);
    await expect(tally.places.undo(batch)).rejects.toThrow("No such answer");
  });

  it("owed stays with them and isn't asked again; later is asked next month", async () => {
    const { tally, ids } = await start();
    await tally.places.answer(ids.slice(0, 2), { as: "later" });
    expect((await tally.places.list()).questions).toEqual([]);
    const { tally: next, ids: again } = await start("2027-01-02");
    await next.places.answer(again.slice(0, 3), { as: "owed" });
    const v = await next.places.list();
    expect([v.questions, v.people[0]!.amount]).toEqual([[], 550]);
  });

  it("hints when all that is open with two names cancels out, and asks about them once", async () => {
    const { tally, ids, add } = await start();
    await tally.places.answer(ids.slice(1, 3), { as: "mine" });
    await add("2026-11-10", "Sam", 80);
    await tally.run();
    const v = await tally.places.list();
    expect([v.same, v.questions.map((q) => q.who)]).toEqual([[{ a: "Robin", b: "Sam" }], ["Robin"]]);
    await add("2026-11-12", "Sam", 40);
    await tally.run();
    expect((await tally.places.list()).same).toEqual([]);
  });

  const december = async (tally: ReturnType<typeof createTally>) => {
    const m = (await tally.report("2026-12"))!;
    return { spent: m.spending, earned: m.income, stayed: Math.round((m.kept - m.saved - m.laidOut) * 100) / 100 };
  };
  const personIn = async (tally: ReturnType<typeof createTally>, who: string) => (await tally.places.list()).people.find((p) => p.who === who)!;

  it.each([
    { back: 497.7, amount: 2.3, as: "spent", spent: 2.3, earned: 0 },
    { back: 502.3, amount: -2.3, as: "earned", spent: 0, earned: 2.3 },
  ])("calls a small difference even: $amount is $as, and what comes later starts from nothing", async ({ back, amount, as, spent, earned }) => {
    const { tally, ids, add } = await start();
    const { personId } = await personIn(tally, "Robin");
    await expect(tally.places.even(personId!, { category: "Other" })).rejects.toThrow("small difference");
    await tally.places.answer(ids.slice(0, 2), { as: "mine" });
    await add("2026-12-06", "Robin", back);
    await tally.run();
    const [was, month] = [await personIn(tally, "Robin"), await december(tally)];
    expect(was).toMatchObject({ amount, small: true, even: { as } });
    await expect(tally.places.even(personId!)).rejects.toThrow("Choose a category");
    const { batch } = await tally.places.even(personId!, { category: "Other" });
    const now = await personIn(tally, "Robin");
    expect(now).toMatchObject({ amount: 0, small: false });
    expect(now.entries.filter((e) => e.even === batch).map((e) => e.as?.category ?? null).sort()).toEqual(["Other", null]);
    // It was with someone, now it is spent or earned: what stayed with you is the same.
    expect(await december(tally)).toEqual({ spent, earned, stayed: month.stayed });
    await expect(tally.places.answer([now.entries[0]!.id], { as: "mine" })).rejects.toThrow("called it even");
    await add("2026-12-20", "Robin", -2.3);
    await tally.run();
    expect((await personIn(tally, "Robin")).amount).toBe(2.3);
    await tally.categories.rename("Other", "Small things");
    expect((await tally.report("2026-12"))!.byCategory.map((c) => c.category)).toEqual(as === "spent" ? ["Small things"] : []);
    await tally.places.undo(batch);
    expect((await personIn(tally, "Robin")).amount).toBe(Math.round((amount + 2.3) * 100) / 100);
    expect(await december(tally)).toMatchObject({ spent: 0, earned: 0 });
  });

  it.each([
    { back: 20, amount: 0.65, even: { as: "spent", category: "Food" }, spent: 21.3, earned: 0 },
    { back: 21.65, amount: -1, even: { as: "earned" }, spent: 20.65, earned: 1 },
  ])("calls the rest of a split even too: $amount", async ({ back, amount, even, spent, earned }) => {
    const { tally, add } = await start();
    const { id } = await tally.people.create({ name: "Kim", relation: "friend" });
    const dinner = await add("2026-12-10", "Dinner", -41.3);
    await tally.rows.update(dinner, { kind: "Spend", category: "Food" });
    await tally.debts.split(dinner, { people: [{ personId: id, weight: 1 }], myWeight: 1 });
    await tally.debts.assign(await add("2026-12-11", "Kim", back), id);
    const [was, month] = [await personIn(tally, "Kim"), await december(tally)];
    expect(was).toMatchObject({ amount, small: true });
    expect(was.even).toEqual(even);
    const { batch } = await tally.places.even(id, { category: amount < 0 ? "Other" : null });
    expect((await personIn(tally, "Kim")).amount).toBe(0);
    expect((await tally.debts.balances()).find((b) => b.personId === id)?.owes).toBe(0);
    expect(await december(tally)).toEqual({ spent, earned, stayed: month.stayed });
    await tally.places.undo(batch);
    expect([await personIn(tally, "Kim"), await december(tally)]).toEqual([was, month]);
  });

  it("only clears what no payment is behind", async () => {
    const { tally } = await start();
    const { id } = await tally.people.create({ name: "Kim", relation: "friend" });
    await tally.debts.add(id, -5, "taxi");
    const [was, month] = [await personIn(tally, "Kim"), await december(tally)];
    expect(was.even).toBeUndefined();
    await tally.places.even(id);
    expect([(await personIn(tally, "Kim")).amount, await december(tally)]).toEqual([0, month]);
  });

  it("takes what you let go of a split off that person's part, once", async () => {
    const { tally, add } = await start();
    const [kim, lee] = await Promise.all(["Kim", "Lee"].map(async (name) => (await tally.people.create({ name, relation: "friend" })).id)) as [string, string];
    const dinner = await add("2026-12-10", "Dinner", -90);
    await tally.rows.update(dinner, { kind: "Spend", category: "Food" });
    await tally.debts.split(dinner, { people: [{ personId: kim, weight: 1 }, { personId: lee, weight: 1 }], myWeight: 1 });
    await tally.debts.writeOff(kim, { amount: 5 });
    expect([(await personIn(tally, "Kim")).amount, (await personIn(tally, "Lee")).amount, (await december(tally)).spent]).toEqual([25, 30, 35]);
  });

  it("refuses payments that aren't there and answers that say nothing", async () => {
    const { tally, ids } = await start();
    await expect(tally.places.answer(["nope"], { as: "owed" })).rejects.toThrow("No such payment");
    await expect(tally.places.answer(ids, { as: "spent", category: "" })).rejects.toThrow("Choose a category");
    await expect(tally.places.answer(ids, { as: "with", personId: "nope" })).rejects.toThrow("No such person");
  });
});
