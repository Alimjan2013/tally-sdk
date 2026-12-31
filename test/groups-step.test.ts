import { beforeEach, describe, expect, it } from "vitest";
import { myAmount } from "../src/core/report";
import type { Person } from "../src/core/people";
import { OWNER, testApp, type TestApp } from "./helpers/app";

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe("shared events in the owner's ledger (groups step)", () => {
  let app: TestApp;
  const ev = () => app.event(event);
  let event: string;
  let me: string;
  let bea: string;
  let cal: string;
  let beaP: Person;
  let n = 0;
  const bank = async (date: string, amount: number, name: string, extra: Record<string, unknown> = {}) => {
    const importId = `g${++n}`;
    await app.store().import([{ importId, date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", account: "Everyday", kind: amount < 0 ? "Spend" : null, category: amount < 0 ? "Travel" : null, share: 1, needsReview: amount > 0, ...extra } as any]);
    return (await app.db("ledger", OWNER).query("select id from facts where external_id = ?", [importId]))[0]!.id as string;
  };
  const rows = () => app.store().rows.list({ from: "0001-01-01", to: "9999-12-31" });
  const row = async (id: string) => (await rows()).find((r) => r.id === id)!;
  const run = () => app.store().step("groups");
  const equal = () => ({ by: "weights" as const, weights: { [me]: 1, [bea]: 1, [cal]: 1 } });

  beforeEach(async () => {
    app = await testApp();
    event = (await app.store().trips.create({ name: "Cabin", start: day(-10), end: day(-5) })).id;
    beaP = await app.store().people.create({ name: "Bea", aliases: ["Beatrice Stone"] });
    await app.request(`/api/events/${event}/group`, { method: "POST", headers: { Authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify({ ownerName: "Me", count: 3 }) });
    const g = await ev().load();
    [me, bea, cal] = g.members.map((m) => m.id);
    await ev().setMember(bea, { personId: beaP.id });
  });

  it("links a cost you paid to its bank row, and puts only your part of the event on it", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    // A friend's cost you share: your part of it also goes on your row.
    await ev().addCost({ title: "Food", cents: 6000, paidBy: bea, split: equal(), date: day(-8) }, bea);
    const r = (await run()) as any;
    expect(r).toMatchObject({ linked: 1, rows: 1 });
    const t = await row(hotel);
    expect(myAmount(t)).toBe(-120); // 100 of the cabin + 20 of the food
    expect(t.trip).toBe(event);
    expect((await ev().load()).costs.find((c) => c.title === "Cabin")).toMatchObject({ factId: hotel, waiting: false });
    // Running again changes nothing.
    expect(await run()).toMatchObject({ linked: 0, rows: 0, released: 0 });
  });

  it("money a friend sends back is a Move with them, never a personal debt; a guess needs their name and the exact amount", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    // Bea also owes you something personal: the event's money must not go there.
    await app.store().debts.add(beaP.id, 50, "Concert");
    const wrong = await bank(day(-3), 99, "BEATRICE STONE");
    const back = await bank(day(-2), 100, "BEATRICE STONE");
    await run();
    expect(await row(back)).toMatchObject({ kind: "Move", to: "person" });
    expect((await row(wrong)).kind).not.toBe("Move");
    const g = await ev().load();
    expect(g.payments).toMatchObject([{ from: bea, to: me, cents: 10000, factId: back }]);
    expect(g.balances.find((b) => b.member === bea)!.net).toBe(0);
    // Settle-up leaves the event's row alone; Bea still owes the concert.
    await app.store().step("settle");
    expect((await app.store().debts.list()).filter((d) => d.personId === beaP.id).reduce((s, d) => s + d.amount, 0)).toBe(50);
  });

  it("money from someone who owes you both ways is asked about, unless it is exactly one of the two", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await app.store().debts.add(beaP.id, 2000, "Deposit");
    const rounded = await bank(day(-1), 99.5, "BEATRICE STONE", { kind: "Spend", needsReview: true });
    await run();
    await app.store().step("settle");
    expect(await row(rounded)).toMatchObject({ needsReview: true });
    expect((await row(rounded)).kind).not.toBe("Move");
    expect((await app.store().debts.list()).reduce((s, d) => s + d.amount, 0)).toBe(2000);
    // You say it was the deposit: it stays that way.
    await app.store().debts.assign(rounded, beaP.id);
    await run();
    expect(await row(rounded)).toMatchObject({ kind: "Move", to: "person", needsReview: false });
    expect((await app.store().debts.list()).reduce((s, d) => s + d.amount, 0)).toBe(1900.5);
  });

  it("money from before the event is not asked about", async () => {
    const old = await bank(day(-90), 40, "BEATRICE STONE", { kind: "Spend", needsReview: false });
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await bank(day(-9), -300, "Cabin Rentals");
    await app.store().debts.add(beaP.id, 2000, "Deposit");
    await run();
    expect(await row(old)).toMatchObject({ needsReview: false });
  });

  it("an amount that is both the event's and a personal debt is asked about too", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await app.store().debts.add(beaP.id, 100, "Concert");
    const back = await bank(day(-1), 100, "BEATRICE STONE", { kind: "Spend", needsReview: true });
    await run();
    await app.store().step("settle");
    expect(await row(back)).toMatchObject({ needsReview: true });
    expect((await ev().load()).payments).toHaveLength(0);
  });

  it("a payment the bank already shows can't be marked paid again", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await run();
    await bank(day(-1), 100, "BEATRICE STONE");
    await run();
    await expect(ev().addPayment({ from: bea, to: me, cents: 10000 }, bea)).rejects.toThrow("already written down");
  });

  it("marked paid, with the money far from that day: one payment, not two", async () => {
    await bank(day(-60), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-60) }, me);
    await ev().addPayment({ from: bea, to: me, cents: 10000 }, bea);
    const back = await bank(day(-30), 100, "BEATRICE STONE");
    await run();
    expect((await ev().load()).payments).toMatchObject([{ factId: back, waiting: false }]);
    expect((await ev().load()).balances.find((b) => b.member === bea)!.net).toBe(0);
  });

  it("a row in the event can't also be split or given to a person", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await run();
    await expect(app.store().debts.split(hotel, { people: [{ personId: beaP.id, weight: 1 }], myWeight: 1 })).rejects.toThrow("part of a shared event");
    await expect(app.store().debts.assign(hotel, beaP.id)).rejects.toThrow("part of a shared event");
  });

  it("a claim waits for its bank row: Cal says he paid you", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await ev().addPayment({ from: cal, to: me, cents: 10000 }, cal);
    expect((await ev().load()).payments[0].waiting).toBe(true);
    await run();
    expect((await ev().load()).payments[0].waiting).toBe(true);
    const inn = await bank(day(0), 100, "MOBILEPAY 12345");
    await run();
    expect((await ev().load()).payments[0]).toMatchObject({ waiting: false, factId: inn });
    expect(await row(inn)).toMatchObject({ kind: "Move", to: "person" });
  });

  it("if you paid less than your share, the rest is a cost on your transfer out", async () => {
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: bea, split: equal(), date: day(-10) }, bea);
    const out = await bank(day(-1), -150, "To Beatrice Stone", { kind: "Move" });
    await ev().addPayment({ from: me, to: bea, cents: 15000 }, me);
    await run();
    const t = await row(out);
    expect(t.kind).toBe("Spend");
    expect(myAmount(t)).toBe(-100); // your third of the cabin; the other 50 is lent
  });

  it("a row split with people row by row stays out of the event", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    await app.store().debts.split(hotel, { people: [{ personId: beaP.id, weight: 1 }], myWeight: 1 });
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await run();
    expect((await ev().load()).costs[0].waiting).toBe(true);
    expect((await row(hotel)).share).toBe(0.5);
  });

  it("a removed cost gives its row back what it had", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await run();
    expect((await row(hotel)).share).toBeCloseTo(1 / 3);
    await ev().deleteCost(cost, null);
    expect(await run()).toMatchObject({ released: 1 });
    expect(await row(hotel)).toMatchObject({ share: 1, kind: "Spend", category: "Travel" });
  });

  it("a field you change by hand afterwards stays yours", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    await ev().linkRow("cost", cost, { id: hotel, cents: 30000 });
    await run();
    await new Promise((r) => setTimeout(r, 5));
    await app.store().rows.update(hotel, { share: 0.5 } as any);
    await run();
    expect((await row(hotel)).share).toBe(0.5);
  });

  it("taking a bank row off a cost or payment brings back the amount written down", async () => {
    const hotel = await bank(day(-9), -291.5, "Cabin Rentals");
    const other = await bank(day(-8), -280, "Cabin Rentals");
    const back = await bank(day(-1), 95, "Beatrice Stone");
    const cost = await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    const paid = await ev().addPayment({ from: bea, to: me, cents: 10000 }, me);
    await ev().linkRow("cost", cost, { id: hotel, cents: 29150 });
    await ev().linkRow("cost", cost, { id: other, cents: 28000 });
    await ev().linkRow("payment", paid, { id: back, cents: 9500 });
    const now = async () => { const g = await ev().load(); return [g.costs[0]!, g.payments[0]!].map((x) => [x.cents, x.factId]); };
    expect(await now()).toEqual([[28000, other], [9500, back]]);
    await ev().linkRow("cost", cost, null);
    await ev().linkRow("payment", paid, null);
    expect(await run()).toMatchObject({ linked: 0 });
    expect(await now()).toEqual([[30000, null], [10000, null]]);
  });

  it("a friend saying you paid something waits for you to pick the row", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, bea);
    expect(await run()).toMatchObject({ linked: 0 });
    expect((await row(hotel)).share).toBe(1);
    await ev().linkRow("cost", cost, { id: hotel, cents: 30000 });
    await run();
    expect((await row(hotel)).share).toBeCloseTo(1 / 3);
  });

  it("a cost nobody signed, or a friend's \"you paid me\", waits for you too", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const out = await bank(day(-1), -100, "To Beatrice Stone");
    await ev().addCost({ title: "Cabin", cents: 30000, paidBy: me, split: { by: "weights", weights: { [bea]: 1 } }, date: day(-10) }, null);
    await ev().addPayment({ from: me, to: bea, cents: 10000 }, bea);
    expect(await run()).toMatchObject({ linked: 0 });
    expect(await row(hotel)).toMatchObject({ kind: "Spend", share: 1 });
    expect(await row(out)).toMatchObject({ kind: "Spend", share: 1 });
  });

  it("a friend's \"I paid you\" can't take money in that is filed as something else", async () => {
    const pay = await bank(day(-1), 2500, "Employer Oy", { kind: "Earn", category: "Salary", needsReview: false });
    await ev().addPayment({ from: cal, to: me, cents: 250000 }, cal);
    expect(await run()).toMatchObject({ linked: 0 });
    expect(await row(pay)).toMatchObject({ kind: "Earn", category: "Salary" });
  });

  it("a cost of yours that a friend changed is not your word any more", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await ev().addCost({ title: "Cabin", cents: 29900, paidBy: me, split: equal(), date: day(-10) }, me);
    await ev().updateCost(cost, { cents: 30000 }, bea);
    expect(await run()).toMatchObject({ linked: 0 });
    expect((await row(hotel)).share).toBe(1);
  });
});
