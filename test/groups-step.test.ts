import { beforeEach, describe, expect, it } from "vitest";
import { neonStore } from "../src/core/db/neon-store";
import { addCost, addPayment, linkRow, loadGroup, startGroup, setMember, deleteCost } from "../src/core/db/groups";
import { myAmount } from "../src/core/report";
import type { Person } from "../src/core/people";
import { testDb } from "./helpers/pglite";

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe("shared events in the owner's ledger (groups step)", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  let event: string;
  let me: string;
  let bea: string;
  let cal: string;
  let beaP: Person;
  let n = 0;
  const bank = async (date: string, amount: number, name: string, extra: Record<string, unknown> = {}) => {
    const importId = `g${++n}`;
    await neonStore(db).import([{ importId, date, name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "", account: "Revolut", kind: amount < 0 ? "Spend" : null, category: amount < 0 ? "Transport & Travel" : null, share: 1, needsReview: amount > 0, ...extra } as any]);
    return (await db.query("select id::text from facts where external_id = $1", [importId]))[0].id as string;
  };
  const rows = () => neonStore(db).rows.list({ from: "0001-01-01", to: "9999-12-31" });
  const row = async (id: string) => (await rows()).find((r) => r.id === id)!;
  const run = () => neonStore(db).step("groups");
  const equal = () => ({ by: "weights" as const, weights: { [me]: 1, [bea]: 1, [cal]: 1 } });

  beforeEach(async () => {
    db = await testDb();
    event = (await neonStore(db).trips.create({ name: "Cabin", start: day(-10), end: day(-5) })).id;
    beaP = await neonStore(db).people.create({ name: "Bea", aliases: ["Beatrice Stone"] });
    await startGroup(db, event, "Me", 3);
    const g = await loadGroup(db, event);
    [me, bea, cal] = g.members.map((m) => m.id);
    await setMember(db, event, bea, { personId: beaP.id });
  });

  it("links a cost you paid to its bank row, and puts only your part of the event on it", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, me);
    // A friend's cost you share: your part of it also goes on your row.
    await addCost(db, event, { title: "Food", cents: 6000, paidBy: bea, split: equal(), date: day(-8) }, bea);
    const r = (await run()) as any;
    expect(r).toMatchObject({ linked: 1, rows: 1 });
    const t = await row(hotel);
    expect(myAmount(t)).toBe(-120); // 100 of the cabin + 20 of the food
    expect(t.trip).toBe(event);
    expect((await loadGroup(db, event)).costs.find((c) => c.title === "Cabin")).toMatchObject({ factId: hotel, waiting: false });
    // Running again changes nothing.
    expect(await run()).toMatchObject({ linked: 0, rows: 0, released: 0 });
  });

  it("money a friend sends back is a Move with them, never a personal debt; a guess needs their name and the exact amount", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, null);
    // Bea also owes you something personal: the event's money must not go there.
    await neonStore(db).debts.add(beaP.id, 50, "Concert");
    const wrong = await bank(day(-3), 99, "BEATRICE STONE");
    const back = await bank(day(-2), 100, "BEATRICE STONE");
    await run();
    expect(await row(back)).toMatchObject({ kind: "Move", to: "person" });
    expect((await row(wrong)).kind).not.toBe("Move");
    const g = await loadGroup(db, event);
    expect(g.payments).toMatchObject([{ from: bea, to: me, cents: 10000, factId: back }]);
    expect(g.balances.find((b) => b.member === bea)!.net).toBe(0);
    // Settle-up leaves the event's row alone; Bea still owes the concert.
    await neonStore(db).step("settle");
    expect((await neonStore(db).debts.list()).filter((d) => d.personId === beaP.id).reduce((s, d) => s + d.amount, 0)).toBe(50);
  });

  it("a claim waits for its bank row: Cal says he paid you", async () => {
    await bank(day(-9), -300, "Cabin Rentals");
    await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, null);
    await addPayment(db, event, { from: cal, to: me, cents: 10000 }, cal);
    expect((await loadGroup(db, event)).payments[0].waiting).toBe(true);
    await run();
    expect((await loadGroup(db, event)).payments[0].waiting).toBe(true);
    const inn = await bank(day(0), 100, "MOBILEPAY 12345");
    await run();
    expect((await loadGroup(db, event)).payments[0]).toMatchObject({ waiting: false, factId: inn });
    expect(await row(inn)).toMatchObject({ kind: "Move", to: "person" });
  });

  it("if you paid less than your share, the rest is a cost on your transfer out", async () => {
    await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: bea, split: equal(), date: day(-10) }, bea);
    const out = await bank(day(-1), -100, "To Beatrice Stone");
    await addPayment(db, event, { from: me, to: bea, cents: 10000 }, me);
    await run();
    const t = await row(out);
    expect(t).toMatchObject({ kind: "Spend", share: 1 });
    expect(myAmount(t)).toBe(-100);
  });

  it("a row split with people row by row stays out of the event", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    await neonStore(db).debts.split(hotel, { people: [{ personId: beaP.id, weight: 1 }], myWeight: 1 });
    await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, null);
    await run();
    expect((await loadGroup(db, event)).costs[0].waiting).toBe(true);
    expect((await row(hotel)).share).toBe(0.5);
  });

  it("a removed cost gives its row back what it had", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, null);
    await run();
    expect((await row(hotel)).share).toBeCloseTo(1 / 3);
    await deleteCost(db, event, cost, null);
    expect(await run()).toMatchObject({ released: 1 });
    expect(await row(hotel)).toMatchObject({ share: 1, kind: "Spend", category: "Transport & Travel" });
  });

  it("a field you change by hand afterwards stays yours", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, null);
    await linkRow(db, event, "cost", cost, { id: hotel, cents: 30000 });
    await run();
    await new Promise((r) => setTimeout(r, 5));
    await neonStore(db).rows.update(hotel, { share: 0.5 } as any);
    await run();
    expect((await row(hotel)).share).toBe(0.5);
  });

  it("a friend saying you paid something waits for you to pick the row", async () => {
    const hotel = await bank(day(-9), -300, "Cabin Rentals");
    const cost = await addCost(db, event, { title: "Cabin", cents: 30000, paidBy: me, split: equal(), date: day(-10) }, bea);
    expect(await run()).toMatchObject({ linked: 0 });
    expect((await row(hotel)).share).toBe(1);
    await linkRow(db, event, "cost", cost, { id: hotel, cents: 30000 });
    await run();
    expect((await row(hotel)).share).toBeCloseTo(1 / 3);
  });
});
