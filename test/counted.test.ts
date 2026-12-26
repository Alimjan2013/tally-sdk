/** What you say about money with a person, and what its place says, is what every list and total shows. */
import { expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";

/** Two answers in one millisecond have no order. */
const later = () => new Promise((r) => setTimeout(r, 5));

async function start() {
  const tally = createTally({ store: memoryStore(), today: () => "2026-12-22" });
  await tally.tell({ accounts: [{ name: "Main" }], rules: [{ id: "robin", when: { name: "robin" }, then: { kind: "Move", to: "person" } }, { id: "sam", when: { name: "sam" }, then: { kind: "Spend", review: true } }] });
  const add = async (date: string, name: string, amount: number) => (await tally.rows.add({ account: "Main", date, name, amount })).id;
  const id = await add("2026-11-05", "Robin", -80);
  await tally.run();
  const month = async () => {
    const m = (await tally.report("2026-11"))!;
    return [m.spending, m.income, m.laidOut];
  };
  const row = async (of = id) => (await tally.rows.get(of))!;
  return { tally, add, id, month, row };
}

it("an answer changes the month, the lists and the payment itself; taking it back undoes all three", async () => {
  const { tally, id, month, row } = await start();
  const before = await row();
  expect([await month(), before.kind, before.to]).toEqual([[0, 0, 80], "Move", "person"]);
  const { batch } = await tally.places.answer([id], { as: "spent", category: "Gifts" });
  expect(await month()).toEqual([80, 0, 0]);
  expect(await row()).toMatchObject({ kind: "Spend", category: "Gifts" });
  expect((await tally.rows.list()).find((r) => r.id === id)).toMatchObject({ kind: "Spend", category: "Gifts" });
  expect((await tally.report("2026-11"))!.byCategory).toMatchObject([{ category: "Gifts", amount: 80 }]);
  expect(await tally.categories.list()).toContain("Gifts");
  await tally.places.undo(batch);
  expect([await month(), await row()]).toEqual([[0, 0, 80], before]);
});

it("the last thing you said counts: filing the payment replaces an answer, and an answer replaces how it was filed", async () => {
  const { tally, id, month } = await start();
  await tally.places.answer([id], { as: "spent", category: "Gifts" });
  await later();
  await tally.rows.update(id, { kind: "Move", category: null, to: null });
  expect(await month()).toEqual([0, 0, 0]);
  await later();
  await tally.places.answer([id], { as: "earned", category: "Refunds" });
  expect((await tally.rows.get(id))!.kind).toBe("Earn");
});

it("a payment you answered as spent can be split, and keeps its category", async () => {
  const { tally, id, month } = await start();
  const { id: kim } = await tally.people.create({ name: "Kim", relation: "friend" });
  await expect(tally.debts.split(id, { people: [{ personId: kim, weight: 1 }], myWeight: 1 })).rejects.toThrow("Only a cost");
  await tally.places.answer([id], { as: "spent", category: "Food" });
  await later();
  await tally.debts.split(id, { people: [{ personId: kim, weight: 1 }], myWeight: 1 });
  expect([await month(), (await tally.rows.get(id))!.category]).toEqual([[40, 0, 40], "Food"]);
});

it("renaming a category moves the payments you answered with it", async () => {
  const { tally, id, row } = await start();
  await tally.places.answer([id], { as: "spent", category: "Gifts" });
  expect((await tally.categories.rename("Gifts", "Presents")).rows).toBe(1);
  expect((await row()).category).toBe("Presents");
});

it("money in that nobody explained waits; an answer settles it", async () => {
  const { tally, add, month, row } = await start();
  const into = await add("2026-11-08", "Sam", 25);
  await tally.run();
  expect([(await row(into)).needsReview, await month()]).toEqual([true, [0, 0, 80]]);
  await tally.places.answer([into], { as: "earned", category: "Refunds" });
  expect(await row(into)).toMatchObject({ kind: "Earn", needsReview: false });
  expect(await month()).toEqual([0, 25, 80]);
});
