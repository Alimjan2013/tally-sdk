import { describe, expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { notAPerson } from "../src/core/everyone";

async function start() {
  const tally = createTally({ store: memoryStore(), today: () => "2026-12-22" });
  await tally.tell({ accounts: [{ name: "Main" }], people: [{ name: "Liisa", relation: "partner", aliases: [] }], rules: [{ id: "people", when: { name: "robin|sam|corner shop" }, then: { kind: "Move", to: "person" } }] });
  const add = async (date: string, name: string, amount: number) => (await tally.rows.add({ account: "Main", date, name, amount })).id;
  const ids = [await add("2026-10-05", "Robin", -80), await add("2026-11-07", "Sam Example", 80)];
  await tally.run();
  const named = async (name: string) => (await tally.people.list()).find((p) => p.name === name)!;
  const money = async () => Object.fromEntries((await tally.places.list()).people.map((p) => [p.who, p.amount]));
  return { tally, ids, add, named, money };
}

describe("one list of people", () => {
  it("has everyone the bank names, with the id the page of money uses", async () => {
    const { tally } = await start();
    expect((await tally.people.list()).map((p) => p.name)).toEqual(["Liisa", "Robin", "Sam Example"]);
    const ids = new Map((await tally.people.list()).map((p) => [p.name, p.id]));
    for (const p of (await tally.places.list()).people) expect(p.personId).toBe(ids.get(p.who));
  });

  it("keeps someone's id the first time something is said about them", async () => {
    const { tally, ids, named } = await start();
    const robin = await named("Robin");
    await tally.debts.add(robin.id, 10, "Tickets");
    expect(await named("Robin")).toEqual(robin);
    const renamed = await tally.people.update((await named("Sam Example")).id, { name: "Sam" });
    expect(renamed.aliases).toEqual(["Sam Example"]);
    expect((await tally.places.list()).people.find((p) => p.who === "Sam")!.entries.map((e) => e.id)).toEqual([ids[1]]);
    await expect(tally.debts.add(crypto.randomUUID(), 10, "Nobody")).rejects.toThrow("No such person");
  });

  it("merges two names into one person, and splits them with nothing lost", async () => {
    const { tally, named, money } = await start();
    const [robin, sam] = [await named("Robin"), await named("Sam Example")];
    await tally.debts.add(robin.id, 10, "Tickets");
    const before = await money();
    expect(before).toEqual({ Robin: 90, "Sam Example": -80 });
    await tally.people.merge(robin.id, sam.id);
    expect(await money()).toEqual({ "Sam Example": 10 });
    expect(await named("Sam Example")).toMatchObject({ aliases: ["Sam Example", "Robin"], also: [{ id: robin.id, name: "Robin" }] });
    // Changing the names that are Sam's own leaves Robin's with Robin.
    await tally.people.update(sam.id, { aliases: ["Sam Example", "Robin", "S. Example"] });
    await tally.people.split(robin.id);
    expect(await money()).toEqual(before);
    expect((await named("Sam Example")).aliases).toEqual(["Sam Example", "S. Example"]);
  });

  it("can go by the name of someone merged into them, and gets the old one back when split", async () => {
    const { tally, named, money } = await start();
    const [robin, sam] = [await named("Robin"), await named("Sam Example")];
    const before = await money();
    await tally.people.merge(sam.id, robin.id);
    expect(await tally.people.update(robin.id, { name: "sam example" })).toMatchObject({ id: robin.id, name: "sam example", aliases: ["Robin", "Sam Example"] });
    expect(await money()).toEqual({ "sam example": 0 });
    await expect(tally.people.create({ name: "Sam Example" })).rejects.toThrow("already someone called");
    await tally.people.split(sam.id);
    expect(await money()).toEqual(before);
    // Undone by hand first, or renamed to something else: a split leaves the name alone.
    await tally.people.merge(sam.id, robin.id);
    await tally.people.update(robin.id, { name: "Sam Example" });
    await tally.people.update(robin.id, { name: "Rob" });
    await tally.people.split(sam.id);
    expect((await tally.people.list()).map((p) => p.name)).toEqual(["Liisa", "Rob", "Sam Example"]);
    await expect(tally.people.update(robin.id, { name: "Sam Example" })).rejects.toThrow("already someone called Sam Example");
  });

  it("refuses the name of someone only the bank names, until the two are merged", async () => {
    const { tally, named, money } = await start();
    const [robin, sam] = [await named("Robin"), await named("Sam Example")];
    const before = await money();
    await expect(tally.people.update(robin.id, { name: "sam example" })).rejects.toThrow("already someone called Sam Example");
    expect(await money()).toEqual(before);
    await tally.people.merge(sam.id, robin.id);
    expect((await tally.people.update(robin.id, { name: "Sam Example" })).name).toBe("Sam Example");
  });

  it("keeps someone's payments when they get another name, and lets them have the old one back", async () => {
    const { tally, named, money } = await start();
    const { id } = await tally.people.create({ name: "Robin" });
    expect((await tally.people.update(id, { name: "Rob" })).aliases).toEqual(["Robin"]);
    expect(await money()).toEqual({ Rob: 80, "Sam Example": -80 });
    await tally.people.update(id, { name: "Robin" });
    expect(await named("Robin")).toMatchObject({ id });
    expect(await money()).toEqual({ Robin: 80, "Sam Example": -80 });
  });

  it("a name both had stays with the one they were merged into", async () => {
    const { tally } = await start();
    const [robin, sam] = [await tally.people.create({ name: "Bob", aliases: ["Robin"] } as any), await tally.people.create({ name: "Sam", aliases: ["Sam Example", "Robin"] } as any)];
    await tally.people.merge(robin.id, sam.id);
    expect((await tally.people.update(sam.id, { aliases: ["Sam Example", "Robin"] })).aliases).toEqual(["Sam Example", "Robin", "Bob"]);
  });

  it("keeps a partner when they are merged, and refuses the same person twice", async () => {
    const { tally, named } = await start();
    const [liisa, robin] = [await named("Liisa"), await named("Robin")];
    expect(await tally.people.merge(liisa.id, robin.id)).toEqual({ id: robin.id, into: liisa.id });
    await expect(tally.people.merge(robin.id, liisa.id)).rejects.toThrow("No such person");
    await expect(tally.people.split(liisa.id)).rejects.toThrow("Nobody to split off");
  });

  it("leaves shops and payment apps out, unless they have money of yours", async () => {
    for (const shop of ["Example Oy", "MobilePay", "示例网络科技有限公司", "示例小店"]) expect([shop, notAPerson(shop)]).toEqual([shop, true]);
    for (const who of ["Robin", "Asta Example", "王小明", "Abel"]) expect([who, notAPerson(who)]).toEqual([who, false]);
    const { tally, add, money } = await start();
    await add("2026-11-01", "Corner Shop Ltd", -20);
    await add("2026-11-02", "Corner Shop Ltd", 20);
    await tally.run();
    expect(Object.keys(await money())).not.toContain("Corner Shop Ltd");
    await add("2026-11-09", "Corner Shop Ltd", -30);
    await tally.run();
    expect(await money()).toMatchObject({ "Corner Shop Ltd": 30 });
    expect(await tally.people.names()).toContain("Robin");
    expect(await tally.people.names()).not.toContain("Corner Shop Ltd");
  });
});
