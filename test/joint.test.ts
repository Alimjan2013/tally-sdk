/** The joint account fronts a cost for one of you, or one of you fronts a shared one: each counts once, for who it was. */
import { describe, expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { effectOf } from "../src/core/together";
import type { ImportRow } from "../src/core/steps/import";

const US = "Matti Meikalainen & Liisa Laine";
type Line = [account: "Main" | "Joint", date: string, name: string, amount: number];

async function household(...lines: Line[]) {
  const store = memoryStore();
  const tally = createTally({ store, today: () => "2026-11-30" });
  await tally.tell({
    accounts: [{ name: "Main" }, { name: "Joint", joint: true, share: 0.5 }],
    rules: [
      { id: "joint-in", when: { joint: true, direction: "in" }, then: { kind: "Move" } },
      { id: "joint-settlement", when: { joint: true, mentionsAny: ["me", "partner"] }, then: { kind: "Spend", review: true, about: "settlement" } },
      { id: "to-from-joint", when: { joint: false, mentionsAll: ["me", "partner"] }, then: { kind: "Move" } },
      { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Things" } },
    ],
  });
  await tally.people.create({ name: "Matti", relation: "me", aliases: ["Matti Meikalainen"] });
  const { id: partner } = await tally.people.create({ name: "Liisa", relation: "partner", aliases: ["Liisa Laine"] });
  await tally.import(lines.map(([account, date, name, amount], i): ImportRow => ({ importId: `line-${i}`, account, date: `2026-11-${date}`, name, amount, currency: "EUR", fee: 0, bankType: "", notes: "" })));
  await tally.run();
  const spent = async () => (await tally.report("2026-11"))!.spending;
  const row = async (name: string) => (await tally.rows.list()).find((r) => r.name === name)!;
  const owes = async () => (await tally.debts.balances()).find((b) => b.personId === partner)?.owes ?? 0;
  return { tally, store, spent, row, owes, partner };
}
const iPutIn = (day: string, amount: number): Line[] => [["Main", day, `To ${US}`, -amount], ["Joint", day, "From Matti Meikalainen", amount]];

describe("a joint payment one of you put back", () => {
  it("answered as usual, it moves no money and still shows as an answer", async () => {
    const { tally, store } = await household(["Joint", "05", "Chair shop", -100], ...iPutIn("06", 100));
    const [q] = await tally.joint.questions();
    const before = await store.load();
    await tally.joint.answer(q!.id, "shared");
    const did = effectOf(before, await store.load(), "2026-11-30");
    expect(did).toMatchObject({ payments: [], months: [], answers: [{ about: "joint_payment", name: "Chair shop", amount: -100, was: null, now: "shared" }] });
  });

  it("is asked about: yours whole, or shared after all; undo asks again", async () => {
    const { tally, spent, row } = await household(["Joint", "05", "Chair shop", -100], ...iPutIn("06", 100));
    expect(await spent()).toBe(50);
    const [q, ...more] = await tally.joint.questions();
    expect(more).toEqual([]);
    expect(q).toMatchObject({ id: (await row("Chair shop")).id, amount: 100, by: "me", topUp: { amount: 100, date: "2026-11-06" } });
    const { batch } = await tally.joint.answer(q!.id, "me");
    expect([await spent(), await tally.joint.questions()]).toEqual([100, []]);
    await tally.decisions.undo(batch);
    expect([await spent(), (await tally.joint.questions()).length, (await row("Chair shop")).needsReview]).toEqual([50, 1, false]);
    await tally.joint.answer(q!.id, "shared");
    expect([await spent(), await tally.joint.questions()]).toEqual([50, []]);
  });

  it("can be answered again: the earlier answer and its loan go", async () => {
    const { tally, spent, owes } = await household(...iPutIn("04", 390), ["Joint", "05", "Electronics", -390]);
    const [q] = await tally.joint.questions();
    await tally.joint.answer(q!.id, "partner");
    expect([await spent(), await owes()]).toEqual([0, 390]);
    await tally.joint.answer(q!.id, "shared");
    expect([await spent(), await owes()]).toEqual([195, 0]);
    const { batch } = await tally.joint.answer(q!.id, "partner");
    await tally.joint.answer(q!.id, "partner");
    expect([await spent(), await owes()]).toEqual([0, 390]);
    await expect(tally.undo(batch)).resolves.not.toThrow();
    expect(await owes()).toBe(390);
  });

  it("costs you nothing when your partner put it in for themselves", async () => {
    const { tally, spent, owes } = await household(["Joint", "04", "From Liisa Laine", 36.5], ["Joint", "05", "Bus ticket", -36.5]);
    const [q] = await tally.joint.questions();
    expect(q!.by).toBe("partner");
    await tally.joint.answer(q!.id, "partner");
    expect([await spent(), await owes()]).toEqual([0, 0]);
  });

  it("is a loan when you put it in for your partner, rounded amounts too", async () => {
    const { tally, spent, owes } = await household(...iPutIn("04", 390), ["Joint", "05", "Electronics", -396.4]);
    const [q] = await tally.joint.questions();
    const { batch } = await tally.joint.answer(q!.id, "partner");
    expect([await spent(), await owes()]).toEqual([0, 390]);
    // The joint account paid 6.40 more than you put in; half of that was yours too.
    expect(await tally.report("2026-11")).toMatchObject({ laidOut: 393.2, kept: 0 });
    await tally.undo(batch);
    expect([await spent(), await owes()]).toEqual([198.2, 0]);
  });

  it("is what you owe them when they put it in for you", async () => {
    const { tally, spent, owes } = await household(["Joint", "05", "Coat", -80], ["Joint", "07", "From Liisa Laine", 80]);
    await tally.joint.answer((await tally.joint.questions())[0]!.id, "me");
    expect([await spent(), await owes()]).toEqual([80, -80]);
  });

  it("isn't asked for the usual top-ups: both put in the same, another amount, or long after", async () => {
    const { tally } = await household(
      ["Joint", "05", "Groceries", -50], ...iPutIn("05", 50), ["Joint", "05", "From Liisa Laine", 50],
      ["Joint", "10", "Lamp", -30], ...iPutIn("11", 31), ["Joint", "01", "Pot", -25], ...iPutIn("20", 25),
    );
    expect(await tally.joint.questions()).toEqual([]);
    await expect(tally.joint.answer("nope", "me")).rejects.toThrow("joint account");
  });
});

describe("a shared cost you paid yourself", () => {
  it("counts half once the joint account paid you back", async () => {
    const { spent } = await household(["Main", "05", "Groceries", -100], ["Joint", "06", "To Matti Meikalainen", -100], ["Main", "06", `From ${US}`, 100]);
    expect(await spent()).toBe(50);
  });

  it("also when the money went to an account that isn't imported", async () => {
    const { spent, row } = await household(["Main", "05", "Groceries", -17.21], ["Joint", "06", "To Matti Meikalainen", -17.2]);
    expect(await spent()).toBe(8.6);
    expect(await row("To Matti Meikalainen")).toMatchObject({ kind: "Move", needsReview: false });
  });

  it("waits a week for the other side first, and leaves a payment with no such cost alone", async () => {
    const early = await household(["Main", "27", "Groceries", -20], ["Joint", "28", "To Matti Meikalainen", -20]);
    expect((await early.row("To Matti Meikalainen")).kind).toBe("Spend");
    const alone = await household(["Joint", "06", "To Matti Meikalainen", -20]);
    expect(await alone.spent()).toBe(10);
  });
});

describe("money into the joint account and back", () => {
  const back = (day: string, amount: number): Line[] => [["Joint", day, "To Matti Meikalainen", -amount], ["Main", day, `From ${US}`, amount]];
  const later = (lines: Line[]): ImportRow[] => lines.map(([account, date, name, amount], i) => ({ importId: `later-${i}`, account, date: `2026-11-${date}`, name, amount, currency: "EUR", fee: 0, bankType: "", notes: "" }));
  const asked = async (h: Awaited<ReturnType<typeof household>>) => (await h.tally.places.list()).returned;

  it("the same day was a mistake: no cost on either side, and nothing to answer", async () => {
    const h = await household(["Main", "04", "Groceries", -12], ...iPutIn("05", 1200), ...back("05", 1200));
    expect([await h.spent(), await asked(h)]).toEqual([12, []]);
    for (const name of ["To Matti Meikalainen", `From ${US}`]) expect(await h.row(name)).toMatchObject({ kind: "Move", needsReview: false });
    const partner = await household(["Joint", "05", "From Liisa Laine", 300], ["Joint", "05", "To Liisa Laine", -300]);
    expect([await partner.spent(), await asked(partner)]).toEqual([0, []]);
  });

  it("some days later it is asked, and counts as nothing until then", async () => {
    const h = await household(...iPutIn("05", 1200), ...back("08", 1200));
    const [q, ...more] = await asked(h);
    expect(q).toMatchObject({ who: "Matti", joint: true, first: { amount: 1200, date: "2026-11-05" }, back: { amount: -1200, date: "2026-11-08" }, likely: "mistake" });
    expect([await h.spent(), more, (await h.row("To Matti Meikalainen")).needsReview]).toEqual([0, [], false]);
    await expect(h.tally.places.returned(q!.id, "loan")).rejects.toThrow("joint account");
    // A payback of something tally can't see: half of it is yours, and all of it came back.
    const { batch } = await h.tally.places.returned(q!.id, "payback");
    expect([await h.spent(), await asked(h)]).toEqual([-600, []]);
    await h.tally.places.undo(batch);
    expect([await h.spent(), (await asked(h)).length]).toEqual([0, 1]);
    await h.tally.places.returned(q!.id, "mistake");
    await h.tally.run();
    expect([await h.spent(), await asked(h)]).toEqual([0, []]);
  });

  it("is asked when only some of it came back, or in parts", async () => {
    const h = await household(...iPutIn("05", 1200), ...back("05", 1000), ...back("05", 200));
    expect([await h.spent(), (await asked(h)).map((q) => q.back.amount).sort((a, b) => a - b)]).toEqual([0, [-1000, -200]]);
  });

  it("is a payback as before when you had paid a purchase of that amount, both of you put it in, or the top-up came after", async () => {
    const bought = await household(["Main", "04", "Groceries", -100], ...iPutIn("05", 100), ...back("05", 100));
    expect([await bought.spent(), await asked(bought)]).toEqual([50, []]);
    const both = await household(...iPutIn("05", 50), ["Joint", "05", "From Liisa Laine", 50], ...back("06", 50));
    expect([await asked(both), (await both.row("To Matti Meikalainen")).needsReview]).toEqual([[], true]);
    const before = await household(...back("05", 100), ...iPutIn("06", 100));
    expect(await asked(before)).toEqual([]);
  });

  it("is put right when the money in arrives in a later sync", async () => {
    const h = await household(...back("05", 1200));
    expect((await h.row(`From ${US}`)).kind).toBe("Spend");
    await h.tally.import(later(iPutIn("05", 1200)));
    await h.tally.run();
    expect([await h.spent(), (await h.row(`From ${US}`)).kind]).toEqual([0, "Move"]);
  });

  it("what you said a side is stays after the next run, and your own side follows a joint one you called a move", async () => {
    const h = await household(...back("05", 300));
    await h.tally.rows.update((await h.row("To Matti Meikalainen")).id, { kind: "Move" });
    expect(await h.spent()).toBe(0);
    await h.tally.run();
    expect([await h.spent(), (await h.row(`From ${US}`)).kind]).toEqual([0, "Move"]);
    const own = await household(...back("05", 300));
    await own.tally.rows.update((await own.row(`From ${US}`)).id, { kind: "Move" });
    await own.tally.run();
    expect((await own.row(`From ${US}`)).kind).toBe("Move");
  });
});

describe("money back into the joint account", () => {
  it("from a shop it paid is a refund, whole or in part", async () => {
    const { spent, row } = await household(["Joint", "05", "Chair shop", -60], ["Joint", "06", "Chair shop", 60], ["Joint", "07", "Lamp shop", -40], ["Joint", "09", "Lamp shop", 10]);
    expect(await spent()).toBe(15);
    expect(await row("Lamp shop")).toMatchObject({ category: "Things" });
  });

  it("through a payment app only when it is the same amount", async () => {
    const { spent } = await household(["Joint", "05", "MobilePay", -60], ["Joint", "06", "MobilePay", 20]);
    expect(await spent()).toBe(30);
  });
});

describe("a joint payment split with a friend", () => {
  const dinner = async () => {
    const h = await household(["Joint", "05", "Dinner", -90], ...iPutIn("06", 90));
    const friend = (await h.tally.people.create({ name: "Robin" })).id;
    const id = (await h.row("Dinner")).id;
    const robin = async () => (await h.tally.debts.balances()).find((b) => b.personId === friend)?.owes ?? 0;
    return { ...h, friend, id, robin };
  };

  it("is split whole: three people, a third each", async () => {
    const { tally, spent, friend, partner, id, robin, owes } = await dinner();
    await tally.debts.split(id, { people: [{ personId: friend, weight: 1 }], myWeight: 2 });
    expect([await robin(), await spent()]).toEqual([30, 30]);
    expect(await tally.debts.splitOf(id)).toMatchObject({ myWeight: 2, mine: 30 });
    // Your partner named in it paid already: they are part of the two of you.
    await tally.debts.split(id, { people: [{ personId: friend, weight: 1 }, { personId: partner, weight: 1 }], myWeight: 1 });
    expect([await robin(), await owes(), await spent()]).toEqual([30, 0, 30]);
  });

  it("goes by a share you set by hand too", async () => {
    const { tally, spent, friend, id, robin } = await dinner();
    await tally.rows.update(id, { share: 1 });
    for (const weight of [1, 2]) await tally.debts.split(id, { people: [{ personId: friend, weight }], myWeight: 1 });
    expect([await robin(), await spent()]).toEqual([60, 30]);
    await tally.debts.split(id, { people: [], myWeight: 1 });
    expect(await spent()).toBe(90);
  });

  it("is between you and them when it was yours alone, and nobody owes you for your partner's", async () => {
    const { tally, spent, friend, id, robin } = await dinner();
    const { batch } = await tally.joint.answer(id, "me");
    await tally.debts.split(id, { people: [{ personId: friend, weight: 1 }], myWeight: 1 });
    expect([await robin(), await spent()]).toEqual([45, 45]);
    await expect(tally.undo(batch)).rejects.toThrow("split with Robin");
    await tally.debts.split(id, { people: [], myWeight: 1 });
    expect(await spent()).toBe(90);
    await tally.undo(batch);
    await tally.joint.answer(id, "partner");
    await expect(tally.debts.split(id, { people: [{ personId: friend, weight: 1 }], myWeight: 1 })).rejects.toThrow("partner's");
  });
});
