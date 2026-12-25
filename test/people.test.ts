import { beforeEach, describe, expect, it } from "vitest";
import { dbStore } from "../src/core/db/core";
import { runStep } from "../src/core/pipeline";
import { DEMO_ACCOUNTS } from "../src/core/demo";
import { jointSplit, type Person } from "../src/core/people";
import { aliasHit } from "../src/core/names";
import { summarizeTrip, validateTrip } from "../src/core/trips";
import { balances, matchMoneyIn, splitParts, type Debt } from "../src/core/debts";
import type { Txn } from "../src/core/report";
import { myAmount } from "../src/core/report";
import { neonStore } from "../src/core/db/neon-store";
import { testDb } from "./helpers/pglite";

const txn = (id: string, date: string, amountHome: number, name: string, extra: Partial<Txn> = {}): Txn => ({
  id, date, name, account: "Everyday", amountHome, kind: "Spend", category: "Travel", share: 1, needsReview: false, notes: "", matched: false, ...extra,
});
const person = (id: string, name: string, aliases: string[] = [], relation: Person["relation"] = "friend"): Person => ({ id, name, relation, aliases, notes: "", archived: false });
const entry = (personId: string, amount: number, extra: Partial<Debt> = {}): Debt => ({
  id: `${personId}-${amount}`, personId, txnId: null, kind: "split", amount, weight: 1, source: "you", note: "", date: "2026-11-20", name: "Hotel", rowAmount: null, ...extra,
});

describe("splitting a cost", () => {
  it("gives each person their part in cents and keeps the rest (and any rounding) with you", () => {
    expect(splitParts(100, [{ personId: "a", weight: 1 }, { personId: "b", weight: 1 }], 1)).toEqual({
      parts: [{ personId: "a", weight: 1, amount: 33.33 }, { personId: "b", weight: 1, amount: 33.33 }],
      mine: 33.34,
      share: 0.3334, // 33.34 / 100
    });
    expect(splitParts(4000, [{ personId: "a", weight: 2 }, { personId: "b", weight: 1 }], 1).parts.map((p) => p.amount)).toEqual([2000, 1000]);
  });

  it("never hands out more than the row cost, so your part is never below 0", () => {
    // 0.02 three ways with you: each would round to 0.01, which is 0.03 for a 0.02 row
    expect(splitParts(0.02, [{ personId: "a", weight: 1 }, { personId: "b", weight: 1 }, { personId: "c", weight: 1 }], 1)).toEqual({
      parts: [{ personId: "a", weight: 1, amount: 0 }, { personId: "b", weight: 1, amount: 0.01 }, { personId: "c", weight: 1, amount: 0.01 }],
      mine: 0,
      share: 0,
    });
  });

  it("with no part of your own, the others share every cent of the row", () => {
    // 45.03 two ways: 22.515 each would round to 22.52 + 22.52 = 45.04
    const r = splitParts(45.03, [{ personId: "a", weight: 1 }, { personId: "b", weight: 1 }], 0);
    expect(r.parts.map((p) => p.amount)).toEqual([22.51, 22.52]);
    expect(r).toMatchObject({ mine: 0, share: 0 });
    // 10.01 two ways: 10.00 would leave you 0.01 of a cost that was all theirs
    expect(splitParts(10.01, [{ personId: "a", weight: 1 }, { personId: "b", weight: 1 }], 0).mine).toBe(0);
  });

  it("adds every cent back up to the row for any amount and weights", () => {
    const weights = [[1, 1], [1, 1, 1], [2, 1], [3, 2, 1], [0.5, 1.5]];
    for (let c = 1; c <= 5000; c += 7)
      for (const w of weights)
        for (const my of [0, 0.01, 1]) {
          const r = splitParts(c / 100, w.map((weight, i) => ({ personId: `${i}`, weight })), my);
          const sum = r.parts.reduce((s, p) => s + Math.round(p.amount * 100), 0) + Math.round(r.mine * 100);
          expect(sum).toBe(c);
          expect(r.mine).toBeGreaterThanOrEqual(0);
          expect(r.parts.every((p) => p.amount >= 0)).toBe(true);
          if (my === 0) expect(r.mine).toBe(0);
        }
  });

  it("adds up balances per person, biggest debt first", () => {
    const b = balances([person("a", "A"), person("b", "B")], [entry("a", 100), entry("a", -60, { kind: "repaid" }), entry("b", 500), entry("b", -520, { kind: "repaid" })]);
    expect(b.map((x) => [x.name, x.owes])).toEqual([["A", 40], ["B", -20]]);
  });

  it("sums a trip's parts per person from the split rows", () => {
    const group = { id: "g", name: "Trip", start: "2026-12-08", end: "2026-12-13", notes: "" };
    const rows = [txn("f", "2026-11-11", -1600, "Flights", { share: 0.5 }), txn("h", "2026-11-20", -2400, "Hotel", { share: 0.5 })];
    const t = summarizeTrip(group, rows, [entry("a", 800, { txnId: "f" }), entry("a", 1200, { txnId: "h" }), entry("a", 99, { txnId: "other" })], [person("a", "Friend A")]);
    expect(t).toMatchObject({ total: 4000, netCost: 2000, parts: [{ personId: "a", name: "Friend A", amount: 2000 }] });
  });
});

describe("trips are tags", () => {
  it("counts your part by what was bought, and refunds tagged to the trip come off", () => {
    const trip = { id: "t", name: "Trip", start: null, end: null, notes: "" };
    const rows = [
      txn("f", "2026-09-01", -400, "Flights", { share: 0.5 }),
      txn("d", "2026-12-09", -60, "Dinner", { category: "Dining" }),
      txn("r", "2026-12-11", 20, "Refund", { kind: "Spend", category: "Dining" }),
      txn("x", "2026-12-10", 50, "From a friend", { kind: "Move", to: "person", category: null }),
    ];
    const t = summarizeTrip(trip, rows, [], []);
    expect(t).toMatchObject({ total: 460, netCost: 240 });
    expect(t.byCategory).toEqual([{ category: "Travel", amount: 200 }, { category: "Dining", amount: 40 }]);
    expect(t.rows.map((r) => r.id)).toEqual(["f", "d", "x", "r"]);
  });

  it("checks names and dates", () => {
    expect(validateTrip({ name: " Rome ", start: "2026-12-08", end: "2026-12-13" }, true)).toEqual({ name: "Rome", start: "2026-12-08", end: "2026-12-13" });
    expect(validateTrip({ start: "2026-12-08" }, true)).toMatch(/name/);
    expect(validateTrip({ name: "X", start: "2026-12-13", end: "2026-12-08" }, true)).toMatch(/end/);
    expect(validateTrip({ start: "8.12.2026" }, false)).toMatch(/YYYY-MM-DD/);
    expect(validateTrip({}, false)).toBe("nothing to change");
  });
});

describe("matching money in to a person", () => {
  const people = [person("a", "A", ["Matti Korhonen"]), person("b", "B", ["Maija Virtanen"])];
  it("knows a name in any word order", () => {
    expect(aliasHit("Transfer from MAIJA VIRTANEN", "Virtanen Maija")).toBe(true);
    expect(aliasHit("Transfer from MAIJA VIRTANEN", "Ma")).toBe(false);
    expect(["Перевод от Иван Иванов", "来自Иван Иванов"].map((t) => aliasHit(t, "Иванов Иван"))).toEqual([true, true]);
    expect(aliasHit("Apple Pay deposit by *3333", "*3333")).toBe(true);
    // A name in Chinese is matched whole: not inside a shop's name, nor a longer one's.
    expect(["李小明", "支付宝转账-来自李小明", "李小明餐饮店", "大李小明"].map((t) => aliasHit(t, "李小明"))).toEqual([true, true, false, false]);
    expect(aliasHit("迪丽•卡德尔", "迪丽·卡德尔")).toBe(true);
  });

  it("takes the bank's name when that person owes you, whatever the amount", () => {
    const bals = balances(people, [entry("a", 910.35), entry("b", 500)]);
    expect(matchMoneyIn(txn("x", "2026-12-01", 120, "Transfer from MAIJA VIRTANEN"), people, bals)).toMatchObject({ personId: "b", confidence: 0.97 });
    // A name of someone who owes nothing decides nothing.
    expect(matchMoneyIn(txn("x", "2026-12-01", 120, "Transfer from MAIJA VIRTANEN"), people, balances(people, [entry("a", 910.35)]))).toBeNull();
  });

  it("reads the payer from the bank's note when the text is only the payment app", () => {
    const bals = balances(people, [entry("a", 18.40), entry("b", 18.40)]);
    expect(matchMoneyIn(txn("x", "2026-12-01", 18.40, "VIPPS MOBILEPAY AS,"), people, bals)).toEqual({ ambiguous: true });
    expect(matchMoneyIn(txn("x", "2026-12-01", 18.40, "VIPPS MOBILEPAY AS,"), people, bals, "MobilePay Maija Virtanen")).toMatchObject({ personId: "b", confidence: 0.97 });
    // The text wins when both name someone.
    expect(matchMoneyIn(txn("x", "2026-12-01", 18.40, "Transfer from MATTI KORHONEN"), people, bals, "for Maija Virtanen")).toMatchObject({ personId: "a" });
  });

  it("with no name, takes money that is exactly one person's balance or one of their parts", () => {
    const bals = balances(people, [entry("a", 300), entry("a", 610.35), entry("b", 500)]);
    expect(matchMoneyIn(txn("x", "2026-12-01", 910.35, "MobilePay"), people, bals)).toMatchObject({ personId: "a", confidence: 0.7 });
    expect(matchMoneyIn(txn("x", "2026-12-01", 610.35, "MobilePay"), people, bals)).toMatchObject({ personId: "a" });
    expect(matchMoneyIn(txn("x", "2026-12-01", 910.34, "MobilePay"), people, bals)).toBeNull();
    expect(matchMoneyIn(txn("x", "2026-12-01", -910.35, "MobilePay"), people, bals)).toBeNull();
  });

  it("never takes money from before the person owed you anything", () => {
    const bals = balances(people, [entry("b", 1130, { date: "2026-11-05" })]);
    expect(matchMoneyIn(txn("x", "2026-08-12", 310, "Transfer from MAIJA VIRTANEN"), people, bals)).toBeNull();
    expect(matchMoneyIn(txn("x", "2026-11-04", 1130, "Transfer from MAIJA VIRTANEN"), people, bals)).toMatchObject({ personId: "b" });
  });

  it("leaves it when two people owe the same and no name decides", () => {
    expect(matchMoneyIn(txn("x", "2026-12-01", 500, "MobilePay"), people, balances(people, [entry("a", 500), entry("b", 500)]))).toEqual({ ambiguous: true });
  });
});

describe("the ledger on Postgres", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  let groupId: string;
  let a: Person;
  let b: Person;
  let c: Person;
  let flight: string;
  let hotel: string;
  let n = 0;
  const insertTxn = async (date: string, amount: number, name: string, extra: { trip?: string; account?: string; kind?: string; notes?: string; category?: string | null; needsReview?: boolean } = {}) => {
    const importId = `t${++n}`;
    const { trip, ...rest } = extra;
    await neonStore(db).import([{ importId, date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", account: "Everyday", kind: "Spend", category: "Travel", share: 1, needsReview: false, ...rest } as any]);
    const [r] = await db.query("select id::text from facts where external_id = $1", [importId]);
    if (trip) await neonStore(db).trips.tag(trip, [r.id]);
    return r.id as string;
  };
  const rows = () => neonStore(db).rows.list({ from: "0001-01-01", to: "9999-12-31" });
  const rowOf = async (id: string) => (await rows()).find((r) => r.id === id)!;
  const owes = async (p: Person) => (await neonStore(db).debts.list()).filter((d) => d.personId === p.id).reduce((s, d) => s + d.amount, 0);
  const shareOf = async (id: string) => (await rowOf(id)).share;

  beforeEach(async () => {
    db = await testDb();
    ({ id: groupId } = await neonStore(db).trips.create({ name: "Rome", start: "2026-12-08", end: "2026-12-13" }));
    flight = await insertTxn("2026-11-11", -1600, "Norwegian", { trip: groupId });
    hotel = await insertTxn("2026-11-20", -2400, "Hotel Rome", { trip: groupId });
    a = await neonStore(db).people.create({ name: "Friend A", aliases: ["Matti Korhonen"] });
    b = await neonStore(db).people.create({ name: "Friend B" });
    c = await neonStore(db).people.create({ name: "Friend C" });
  });

  it("splits a trip: your share drops to your part, the rest is owed to you", async () => {
    await neonStore(db).trips.split(groupId, { people: [{ personId: a.id, weight: 2 }, { personId: b.id, weight: 1 }, { personId: c.id, weight: 1 }], myWeight: 1 });
    expect(await shareOf(flight)).toBe(0.2);
    expect(await owes(a)).toBe(1600);
    expect(await owes(b)).toBe(800);
    const trip = (await neonStore(db).trips.list())[0];
    expect(trip).toMatchObject({ total: 4000, netCost: 800 });
    expect(trip.parts.find((p) => p.personId === a.id)?.amount).toBe(1600);
    // Splitting again replaces the old split; nobody makes it all yours again.
    await neonStore(db).debts.split(flight, { people: [], myWeight: 1 });
    expect(await shareOf(flight)).toBe(1);
    expect(await owes(a)).toBe(960);
  });

  it("tags rows by hand, suggests untagged costs from the trip's dates, and deleting the trip only drops the tag", async () => {
    const dinner = await insertTxn("2026-12-09", -80, "Restaurante", { category: "Dining" });
    await insertTxn("2026-12-30", -10, "After the trip");
    let trip = (await neonStore(db).trips.list())[0];
    expect(trip.suggested.map((r) => r.id)).toEqual([dinner]);
    const { before } = await neonStore(db).trips.tag(groupId, [dinner]);
    expect(before).toEqual([{ id: dinner, trip: null }]);
    trip = (await neonStore(db).trips.list())[0];
    expect(trip.suggested).toEqual([]);
    expect(trip.total).toBe(4080);
    expect(trip.byCategory[1]).toEqual({ category: "Dining", amount: 80 });
    await neonStore(db).trips.tag(null, [dinner]);
    expect((await neonStore(db).trips.list())[0].total).toBe(4000);
    expect(await neonStore(db).trips.delete(groupId)).toEqual({ rows: 2 });
    expect((await rows()).filter((r) => r.trip)).toEqual([]);
    expect(await rows()).toHaveLength(4);
  });

  it("files a repayment from money in, which counts 0, and undo puts the row back", async () => {
    await neonStore(db).trips.split(groupId, { people: [{ personId: a.id, weight: 2 }, { personId: b.id, weight: 1 }, { personId: c.id, weight: 1 }], myWeight: 1 });
    const row = await insertTxn("2026-12-02", 1600, "Transfer from MATTI JUHANI KORHONEN", { kind: "Spend", category: null, needsReview: true });
    await insertTxn("2026-12-03", 800, "Salary", { kind: "Earn", category: "Salary", account: "Business" });
    const res = await runStep(dbStore(db), "settle", { today: "2026-12-05" });
    // The salary is 800, what B owes, but filed income is never taken for a repayment.
    expect(res.settled).toBe(1);
    expect(await rowOf(row)).toMatchObject({ kind: "Move", to: "person", category: null, needsReview: false });
    expect(myAmount(txn(row, "2026-12-02", 1600, "x", { kind: "Move", to: "person" }))).toBe(0);
    expect(await owes(a)).toBe(0);

    const mine = (await neonStore(db).decisions.recent()).find((d) => d.txnId === row)!;
    expect(mine.step).toBe("settle");
    await neonStore(db).decisions.undo(mine.id);
    expect(await rowOf(row)).toMatchObject({ kind: "Spend", category: null, needsReview: true });
    expect(await owes(a)).toBe(1600);
    // An undone settle-up is not made again.
    await runStep(dbStore(db), "settle", { today: "2026-12-05" });
    expect(await owes(a)).toBe(1600);
  });

  it("books a payment app's money to the payer in the bank's note, also when it came before the cost was split", async () => {
    const lunch = await insertTxn("2026-12-01", -60, "Restaurant", { category: "Dining" });
    const back = await insertTxn("2026-12-02", 20, "VIPPS MOBILEPAY AS,", { category: null, needsReview: true, kind: undefined, notes: "MobilePay Matti Korhonen" });
    const run = () => runStep(dbStore(db), "settle", { today: "2026-12-05" });
    expect(await run()).toMatchObject({ settled: 0, suggested: 0 });
    await neonStore(db).debts.split(lunch, { people: [{ personId: a.id, weight: 1 }, { personId: b.id, weight: 1 }], myWeight: 1 });
    expect(await run()).toMatchObject({ settled: 1 });
    expect(await rowOf(back)).toMatchObject({ kind: "Move", to: "person", needsReview: false });
    expect([await owes(a), await owes(b)]).toEqual([0, 20]);
  });

  it("takes a cost your employer pays back out of income, never your salary", async () => {
    const db_ = neonStore(db);
    const work = await db_.people.create({ name: "Employer", relation: "other", aliases: ["EMPLOYER OY"] });
    const course = await insertTxn("2026-12-01", -300, "Course", { kind: "Spend", category: null, needsReview: true });
    await db_.debts.assign(course, work.id);
    const income = { kind: "Earn", category: "Salary", account: "Business" } as const;
    const pay = await insertTxn("2026-12-02", 2800, "EMPLOYER OY", income);
    const near = await insertTxn("2026-12-02", 299, "EMPLOYER OY", income);
    const other = await insertTxn("2026-12-02", 300, "SOMEONE ELSE OY", income);
    const run = () => runStep(dbStore(db), "settle", { today: "2026-12-05" });
    expect(await run()).toMatchObject({ settled: 0, suggested: 0 });
    const back = await insertTxn("2026-12-03", 300, "EMPLOYER OY", income);
    expect(await run()).toMatchObject({ settled: 1, suggested: 0 });
    expect(await rowOf(back)).toMatchObject({ kind: "Move", to: "person", category: null, needsReview: false });
    for (const id of [pay, near, other]) expect(await rowOf(id)).toMatchObject({ kind: "Earn", category: "Salary" });
    expect(await owes(work)).toBe(0);
    // Undo makes it income again, and it stays that way.
    await db_.decisions.undo((await db_.decisions.recent()).find((d) => d.txnId === back)!.id);
    expect(await rowOf(back)).toMatchObject({ kind: "Earn", category: "Salary" });
    expect(await run()).toMatchObject({ settled: 0 });
  });

  it("only suggests an equal amount with no name, or far more than they owe, and leaves what a rule filed", async () => {
    await neonStore(db).trips.split(groupId, { people: [{ personId: a.id, weight: 2 }, { personId: b.id, weight: 1 }, { personId: c.id, weight: 1 }], myWeight: 1 });
    const same = await insertTxn("2026-12-02", 1600, "VIPPS MOBILEPAY AS", { kind: "Spend", category: null, needsReview: true });
    const refund = await insertTxn("2026-12-02", 800, "Furniture shop", { kind: "Spend", category: "Dining" });
    const more = await insertTxn("2026-12-03", 2500, "Transfer from MATTI JUHANI KORHONEN", { kind: "Spend", category: null, needsReview: true });
    const run = () => runStep(dbStore(db), "settle", { today: "2026-12-05" });
    expect(await run()).toMatchObject({ settled: 0, suggested: 2 });
    expect(await run()).toMatchObject({ settled: 0, suggested: 0 }); // asked once
    expect(await owes(a)).toBe(1600);
    expect(await rowOf(refund)).toMatchObject({ kind: "Spend", category: "Dining" });
    const s = await neonStore(db).decisions.suggestions();
    expect(s[same]).toMatchObject({ step: "settle", kind: "Move", to: "person", person: a.id });
    expect(s[more]).toMatchObject({ person: a.id });
    await neonStore(db).debts.assign(same, a.id);
    expect(await owes(a)).toBe(0);
    expect((await neonStore(db).decisions.suggestions())[same]).toBeUndefined();
  });

  it("takes a named repayment of any size, and an overpayment means you owe them", async () => {
    await neonStore(db).trips.split(groupId, { people: [{ personId: a.id, weight: 1 }, { personId: b.id, weight: 1 }, { personId: c.id, weight: 1 }], myWeight: 1 });
    await insertTxn("2026-11-16", 450, "Transfer from MATTI JUHANI KORHONEN", { kind: "Spend", category: "Trip" });
    await insertTxn("2026-11-27", 565, "Transfer from MATTI JUHANI KORHONEN", { kind: "Spend", category: "Trip" });
    expect((await runStep(dbStore(db), "settle", { today: "2026-12-01" })).settled).toBe(2);
    expect(await owes(a)).toBe(-15);
  });

  it("lets you say who paid or who you lent to, and take it back", async () => {
    const back = await insertTxn("2026-11-28", 95.50, "Transfer abroad", { kind: "Spend", category: "Trip" });
    const { id } = await neonStore(db).debts.assign(back, b.id);
    expect(await owes(b)).toBe(-95.50);
    await neonStore(db).debts.remove(id);
    expect(await owes(b)).toBe(0);
    expect(await rowOf(back)).toMatchObject({ kind: "Spend", category: "Trip" });

    const loan = await insertTxn("2026-06-06", -120, "Transfer to PARTNER", { kind: "Spend", category: "Other" });
    expect(await neonStore(db).debts.assign(loan, b.id)).toMatchObject({ kind: "lent" });
    expect(await owes(b)).toBe(120);
    // A split cost can't also be a loan.
    await neonStore(db).debts.split(flight, { people: [{ personId: a.id, weight: 1 }], myWeight: 1 });
    await expect(neonStore(db).debts.assign(flight, a.id)).rejects.toThrow(/split/);
  });

  it("takes a split off for one person, and your share goes back up", async () => {
    await neonStore(db).debts.split(hotel, { people: [{ personId: a.id, weight: 1 }, { personId: b.id, weight: 1 }, { personId: c.id, weight: 1 }], myWeight: 1 });
    expect(await shareOf(hotel)).toBe(0.25);
    const d = (await neonStore(db).debts.list()).find((x) => x.personId === c.id)!;
    await neonStore(db).debts.remove(d.id);
    expect(await shareOf(hotel)).toBeCloseTo(1 / 3, 3);
    expect(await owes(c)).toBe(0);
    expect(await owes(a)).toBe(800);
  });

  it("writes down a debt with no bank row, and leaves rows you filed yourself alone", async () => {
    await neonStore(db).debts.add(a.id, 25, "Concert tickets");
    expect(await owes(a)).toBe(25);
    const row = await insertTxn("2026-12-02", 25, "Transfer from MATTI KORHONEN", { kind: "Spend", category: "Other Income", needsReview: true });
    await neonStore(db).rows.update(row, { kind: "Spend", category: "Other Income" });
    expect((await runStep(dbStore(db), "settle", { today: "2026-12-05" })).settled).toBe(0);
  });

  it("a deposit that comes back short: the part kept becomes your cost on the deposit's row, and undo puts it back", async () => {
    const landlord = await neonStore(db).people.create({ name: "Landlord Oy", relation: "other" });
    const deposit = await insertTxn("2026-09-01", -1000, "Vuokranantaja Oy", { kind: "Spend", category: "Housing" });
    expect(await neonStore(db).debts.assign(deposit, landlord.id)).toMatchObject({ kind: "lent" });
    expect(await rowOf(deposit)).toMatchObject({ kind: "Move", to: "person" });
    const refund = await insertTxn("2026-12-10", 800, "Vuokranantaja Oy", { kind: "Spend", category: null, needsReview: true });
    await neonStore(db).debts.assign(refund, landlord.id);
    expect(await owes(landlord)).toBe(200);

    await expect(neonStore(db).debts.writeOff(landlord.id)).rejects.toThrow(/category/);
    await expect(neonStore(db).debts.writeOff(landlord.id, { amount: 250, category: "Housing" })).rejects.toThrow(/at most/);
    const res = await neonStore(db).debts.writeOff(landlord.id, { category: "Housing" });
    expect(res).toMatchObject({ cost: 200, cleared: 0 });
    expect(await owes(landlord)).toBe(0);
    const row = await rowOf(deposit);
    expect(row).toMatchObject({ kind: "Spend", category: "Housing", to: null, needsReview: false });
    expect(myAmount(row)).toBe(-200);
    // A row with a kept part can't be split, and the loan under it can't be undone on its own.
    await expect(neonStore(db).debts.split(deposit, { people: [{ personId: a.id, weight: 1 }], myWeight: 1 })).rejects.toThrow(/kept/);
    const lent = (await neonStore(db).debts.list()).find((d) => d.txnId === deposit && d.kind === "lent")!;
    await expect(neonStore(db).debts.remove(lent.id)).rejects.toThrow(/undo that first/);

    await neonStore(db).debts.remove(res.id);
    expect(await owes(landlord)).toBe(200);
    expect(await rowOf(deposit)).toMatchObject({ kind: "Move", to: "person" });
    expect(myAmount(await rowOf(deposit))).toBe(0);
  });

  it("writing off part of a friend's split raises your share; owed with no row is only cleared", async () => {
    await neonStore(db).debts.split(hotel, { people: [{ personId: b.id, weight: 1 }], myWeight: 1 });
    await neonStore(db).debts.add(b.id, 25, "Concert tickets");
    expect(await owes(b)).toBe(1225);
    const res = await neonStore(db).debts.writeOff(b.id, { amount: 300 });
    expect(res.cost).toBe(300);
    expect(myAmount(await rowOf(hotel))).toBe(-1500);
    expect(await owes(b)).toBe(925);
    // All the rest: 900 more on the hotel row (its whole part), 25 cleared with nothing to count it on.
    expect(await neonStore(db).debts.writeOff(b.id)).toMatchObject({ cost: 900, cleared: 25 });
    expect(await owes(b)).toBe(0);
    expect(myAmount(await rowOf(hotel))).toBe(-2400);
    await expect(neonStore(db).debts.writeOff(b.id)).rejects.toThrow(/don't owe/);
  });

  it("re-checks when names change", async () => {
    await neonStore(db).debts.split(hotel, { people: [{ personId: b.id, weight: 1 }], myWeight: 1 });
    await neonStore(db).people.update(b.id, { aliases: ["Maija Virtanen"] });
    const row = await insertTxn("2026-11-15", 380, "Payment from MAIJA VIRTANEN", { kind: "Spend", category: "Trip" });
    expect((await runStep(dbStore(db), "settle", { today: "2026-12-01" })).settled).toBe(1);
    expect((await neonStore(db).debts.list()).find((d) => d.txnId === row && d.kind === "repaid")?.personId).toBe(b.id);
  });
});

describe("joint account", () => {
  it("splits top-ups between you, your partner and unknown", () => {
    const people = [person("me", "Robin", ["Robin Example"], "me"), person("p", "Partner", ["Sam Example"], "partner")];
    const rows = [
      txn("1", "2026-11-04", 50, "Transfer from EXAMPLE ROBIN", { account: "Our Home", kind: "Move" }),
      txn("2", "2026-11-04", 50, "Transfer from SAM EXAMPLE", { account: "Our Home", kind: "Move" }),
      txn("3", "2026-11-10", 800, "Google Pay deposit by *4444", { account: "Our Home", kind: "Move" }),
      txn("4", "2026-11-11", -80, "Greengrocer", { account: "Our Home", kind: "Spend" }),
      txn("5", "2026-10-20", 100, "Transfer from SAM EXAMPLE", { account: "Our Home", kind: "Move" }),
    ];
    const j = jointSplit(rows, people, [], DEMO_ACCOUNTS);
    expect(j.months).toEqual([
      { month: "2026-11", you: 50, partner: 50, unknown: 800, spent: 80 },
      { month: "2026-10", you: 0, partner: 100, unknown: 0, spent: 0 },
    ]);
    expect([j.you, j.partner, j.unknown]).toEqual([50, 150, 800]);
    expect(j.unknownRows.map((r) => r.id)).toEqual(["3"]);
  });

  it("counts a nameless top-up as yours when the same amount left your own account within a day, once", () => {
    const rows = [
      txn("1", "2026-10-15", 640, "Open banking deposit", { account: "Our Home", kind: "Move" }),
      txn("2", "2026-10-15", 640, "Open banking deposit", { account: "Our Home", kind: "Move" }),
      txn("3", "2026-10-20", 640, "Open banking deposit", { account: "Our Home", kind: "Move" }),
    ];
    const j = jointSplit(rows, [], [{ id: "o", date: "2026-10-14", amountHome: -640 }], DEMO_ACCOUNTS);
    expect([j.you, j.unknown]).toEqual([640, 1280]);
  });
});

describe("splitParts refuses weights it can't share by", () => {
  it("throws instead of looping on zero or bad weights", () => {
    expect(() => splitParts(10, [{ personId: "a", weight: 0 }], 0)).toThrow(/weight/);
    expect(() => splitParts(10, [{ personId: "a", weight: Number.NaN }], 1)).toThrow(/weight/);
    expect(() => splitParts(10, [{ personId: "a", weight: -1 }], 1)).toThrow(/weight/);
  });
});

describe("a split row adds up to the cent", () => {
  it("your part (myAmount from the share) plus everyone's parts is the row, for many rows", () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 3000; k++) {
      const total = -Math.round((rnd() * 2900 + 100) * 100) / 100;
      const people = Array.from({ length: 2 + Math.floor(rnd() * 3) }, (_, i) => ({ personId: `p${i}`, weight: 1 + Math.floor(rnd() * 3) }));
      const { parts, share } = splitParts(total, people, 1);
      const mine = myAmount({ kind: "Spend", amountHome: total, share } as never);
      expect(Math.round(mine * 100) + parts.reduce((s, p) => s + Math.round(p.amount * 100), 0)).toBe(-Math.round(-total * 100));
    }
    const r = splitParts(-2950.48, [{ personId: "a", weight: 1 }, { personId: "b", weight: 1 }], 1);
    expect(myAmount({ kind: "Spend", amountHome: -2950.48, share: r.share } as never)).toBe(-983.5);
  });
});
