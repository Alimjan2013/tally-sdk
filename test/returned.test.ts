/** Money to a person and back: sent by mistake, lent, or a cost paid back. */
import { describe, expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";
import type { ImportRow } from "../src/core/steps/import";

type Line = [date: string, name: string, amount: number];

async function main(...lines: Line[]) {
  const tally = createTally({ store: memoryStore(), today: () => "2026-11-30" });
  await tally.tell({
    accounts: [{ name: "Main" }],
    rules: [
      { id: "in", when: { direction: "in" }, then: { kind: "Spend", about: "person-in", review: true } },
      { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Things" } },
    ],
  });
  await tally.people.create({ name: "Robin", relation: "friend", aliases: ["Robin Example"] });
  let n = 0;
  const bring = async (list: Line[]) => {
    await tally.import(list.map(([date, name, amount]): ImportRow => ({ importId: `line-${n++}`, account: "Main", date, name, amount, currency: "EUR", fee: 0, bankType: "Transfer", notes: "" })));
    await tally.run();
  };
  await bring(lines);
  const month = async (m: string) => (({ spending, income, waiting }) => [spending, income, waiting])((await tally.report(m))!);
  const asked = async () => (await tally.places.list()).returned;
  const owes = async () => (await tally.places.list()).people.find((p) => p.who === "Robin")?.amount ?? 0;
  return { tally, bring, month, asked, owes };
}

describe("money to a person and back", () => {
  it("the same day was a mistake, with anyone", async () => {
    for (const name of ["Robin Example", "Sam Stranger"]) {
      const h = await main(["2026-11-05", name, -400], ["2026-11-05", name, 400]);
      expect([await h.month("2026-11"), await h.asked(), await h.owes()]).toEqual([[0, 0, 0], [], 0]);
    }
  });

  it("days later it is asked once and counts as nothing until then; a loan was on their balance in between", async () => {
    const h = await main(["2026-11-05", "Robin Example", -400]);
    expect(await h.month("2026-11")).toEqual([400, 0, 0]);
    await h.bring([["2026-11-12", "Robin Example", 400]]);
    const [q] = await h.asked();
    expect(q).toMatchObject({ who: "Robin", first: { amount: -400 }, back: { amount: 400 }, likely: "loan" });
    expect(await h.month("2026-11")).toEqual([0, 0, 0]);
    await h.tally.places.returned(q!.id, "loan");
    await h.tally.run();
    expect([await h.month("2026-11"), await h.asked(), await h.owes()]).toEqual([[0, 0, 0], [], 0]);
    const robin = (await h.tally.places.list()).people.find((p) => p.who === "Robin")!;
    expect(robin.entries.map((e) => [e.amount, e.why])).toEqual([[-400, "came-back"], [400, "came-back"]]);
  });

  it("a loan counted as spent weeks ago leaves that month only once you say so; undo puts it back", async () => {
    const h = await main(["2026-09-20", "Robin Example", -400], ["2026-11-05", "Robin Example", 400]);
    expect([await h.month("2026-09"), await h.month("2026-11")]).toEqual([[400, 0, 0], [0, 0, 400]]);
    const { batch } = await h.tally.places.returned((await h.asked())[0]!.id, "loan");
    expect([await h.month("2026-09"), await h.month("2026-11")]).toEqual([[0, 0, 0], [0, 0, 0]]);
    await h.tally.places.undo(batch);
    expect([await h.month("2026-09"), (await h.asked()).length]).toEqual([[400, 0, 0], 1]);
  });

  it("works the other way round: borrowed, then given back", async () => {
    const h = await main(["2026-11-05", "Robin Example", 250], ["2026-11-20", "Robin Example", -250]);
    const [q] = await h.asked();
    expect(q).toMatchObject({ first: { amount: 250 }, back: { amount: -250 }, likely: "loan" });
    await h.tally.places.returned(q!.id, "loan");
    expect([await h.month("2026-11"), await h.owes()]).toEqual([[0, 0, 0], 0]);
  });

  it("a payback takes the cost off in the month it came back", async () => {
    const h = await main(["2026-10-28", "Robin Example", -90], ["2026-11-03", "Robin Example", 90]);
    await h.tally.places.returned((await h.asked())[0]!.id, "payback");
    expect([await h.month("2026-10"), await h.month("2026-11")]).toEqual([[90, 0, 0], [-90, 0, 0]]);
  });

  it("some of it the same day: the rest of a mistake stays spent, of a loan stays with them", async () => {
    const h = await main(["2026-11-05", "Robin Example", -400], ["2026-11-05", "Robin Example", 300]);
    const [q] = await h.asked();
    const { batch } = await h.tally.places.returned(q!.id, "mistake");
    expect([await h.month("2026-11"), await h.owes()]).toEqual([[100, 0, 0], 0]);
    await h.tally.places.undo(batch);
    await h.tally.places.returned(q!.id, "loan");
    expect([await h.month("2026-11"), await h.owes()]).toEqual([[0, 0, 0], 100]);
  });

  it("leaves alone what you said, other amounts, small change days later, and someone else's money", async () => {
    const h = await main(["2026-11-05", "Robin Example", -400], ["2026-11-06", "Robin Example", 350], ["2026-11-10", "Robin Example", -8], ["2026-11-12", "Robin Example", 8], ["2026-11-14", "Robin Example", -70], ["2026-11-15", "Sam Stranger", 70]);
    expect(await h.asked()).toEqual([]);
    const s = await main(["2026-11-05", "Robin Example", -400], ["2026-11-08", "Robin Example", 400]);
    const [q] = await s.asked();
    await s.tally.rows.update(q!.id, { kind: "Earn", category: "Gifts" });
    expect([await s.asked(), await s.month("2026-11")]).toEqual([[], [400, 400, 0]]);
    await expect(s.tally.places.returned(q!.id, "loan")).rejects.toThrow("No such question");
  });
});
