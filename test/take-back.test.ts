/** Taking an import back, and adding one payment by hand, on both stores. */
import { describe, expect, it } from "vitest";
import { postgresStore } from "../src/core/db/postgres-store";
import { createTally, memoryStore } from "../src/index";
import { testDb } from "./helpers/pglite";

const line = (importId: string, account: string, date: string, name: string, amount: number) => ({ importId, account, date, name, amount, currency: "", fee: 0, bankType: "" });

describe.each([
  ["memory", async () => memoryStore()],
  ["Postgres", async () => postgresStore(await testDb({ empty: true }))],
] as const)("%s", (_, store) => {
  async function start() {
    const tally = createTally({ store: await store(), today: () => "2026-12-22" });
    await tally.tell({
      accounts: [{ name: "Main" }, { name: "Shared", share: 0.5 }, { name: "Savings", kind: "savings" }],
      rules: [
        { id: "own", when: { name: "own transfer" }, then: { kind: "Move" } },
        { id: "out", when: { direction: "out" }, then: { kind: "Spend", category: "Food" } },
      ],
    });
    return tally;
  }

  it("a file in the wrong account is taken back and imported into the right one", async () => {
    const tally = await start();
    const file = (account: string) => [line("a", account, "2026-11-05", "Kiosk", -10), line("b", account, "2026-11-06", "Market", -30)];
    const { ids } = await tally.import(file("Main"));
    await tally.run();
    await tally.rows.update(ids[0]!, { category: "Fun", name: "Mine" });
    const before = await tally.report("2026-11");
    expect(before!.spending).toBe(40);

    const { removed, batch } = await tally.rows.remove(ids);
    expect(removed).toBe(2);
    expect(await tally.rows.list()).toEqual([]);
    expect([...(await tally.rows.alreadyHave(file("Main")))]).toEqual([]);

    await tally.undo(batch);
    expect(await tally.report("2026-11")).toEqual(before);
    expect((await tally.rows.get(ids[0]!))!.name).toBe("Mine");

    await tally.rows.remove(ids);
    expect(await tally.import(file("Shared"))).toMatchObject({ created: 2, skipped: 0, errors: [] });
    await tally.run();
    const rows = await tally.rows.list();
    // Nothing of the first time is left: the account's share counts, and the old answer is gone.
    expect(rows.map((r) => [r.account, r.name, r.category, r.share])).toEqual([["Shared", "Market", "Food", 0.5], ["Shared", "Kiosk", "Food", 0.5]]);
    expect((await tally.report("2026-11"))!.spending).toBe(20);
    expect(await tally.import(file("Shared"))).toMatchObject({ created: 0, skipped: 2 });
  });

  it("the other side of a transfer waits again, and pairs again when the line comes back", async () => {
    const tally = await start();
    const out = line("o", "Main", "2026-11-05", "Own transfer", -100);
    const inn = line("i", "Savings", "2026-11-05", "Own transfer", 100);
    await tally.import([out, inn]);
    await tally.run();
    for (const again of [inn, out]) {
      const rows = await tally.rows.list();
      expect(rows.map((r) => [r.matched, r.needsReview])).toEqual([[true, false], [true, false]]);
      await tally.rows.remove([rows.find((r) => r.account === again.account)!.id]);
      expect(await tally.rows.list()).toMatchObject([{ matched: false, needsReview: true }]);
      await tally.import([again]);
      await tally.run();
    }
    expect((await tally.rows.list()).map((r) => [r.matched, r.needsReview])).toEqual([[true, false], [true, false]]);
  });

  it("a line that came back is a first import to every step: the model asks again, a repayment is looked at again", async () => {
    const asked: string[][] = [];
    const day = new Date().toISOString().slice(0, 10); // a debt starts on the day it is entered
    const tally = createTally({
      store: await store(),
      ask: async (rows) => (asked.push(rows.map((r) => r.name)), { answers: rows.map((r) => ({ id: r.id, kind: "Spend" as const, category: "Food", confidence: 0.5, reason: "a guess" })) }),
    });
    await tally.tell({
      accounts: [{ name: "Main" }],
      categories: ["Food"],
      rules: [
        { id: "in", when: { direction: "in" }, then: { kind: "Earn", review: true, about: "person-in" } },
        { id: "out", when: { direction: "out" }, then: { kind: "Spend", review: true } },
      ],
    });
    const robin = await tally.people.create({ name: "Robin", relation: "friend", aliases: ["Robin"] });
    const dinner = await tally.rows.add({ account: "Main", date: "2026-11-05", name: "Dinner", amount: -60 });
    await tally.rows.update(dinner.id, { kind: "Spend", category: "Food" });
    await tally.debts.split(dinner.id, { people: [{ personId: robin.id, weight: 1 }], myWeight: 1 });
    const file = [line("shop", "Main", day, "Kiosk", -5), line("back", "Main", day, "Robin", 45)];
    const look = async () => {
      const { settle } = (await tally.run()) as { settle: unknown };
      const rows = await tally.rows.list();
      const name = new Map(rows.map((r) => [r.id, r.name]));
      const suggestions = Object.entries(await tally.decisions.suggestions()).map(([id, x]) => [name.get(id), { ...x, id: undefined, decisionId: undefined }]);
      return JSON.parse(JSON.stringify({ settle, rows: rows.map((r) => ({ ...r, id: undefined })), suggestions, balances: (await tally.debts.balances()).map((b) => b.owes) }));
    };
    const { ids } = await tally.import(file);
    const first = await look();
    expect(asked).toEqual([["Kiosk"]]);
    expect(first.suggestions).toHaveLength(2);
    await tally.rows.remove(ids);
    await tally.import(file);
    expect(await look()).toEqual(first);
    expect(asked).toEqual([["Kiosk"], ["Kiosk"]]);
  });

  it("taking back can't be undone once the lines were imported again or their pair has another side", async () => {
    const tally = await start();
    const { ids } = await tally.import([line("o", "Main", "2026-11-05", "Own transfer", -40), line("i", "Savings", "2026-11-05", "Own transfer", 40)]);
    await tally.run();
    const again = await tally.rows.remove([ids[1]!]);
    await tally.import([line("i", "Savings", "2026-11-05", "Own transfer", 41)]);
    await expect(tally.undo(again.batch)).rejects.toThrow("imported again");
    await expect(tally.decisions.undo(again.batch)).rejects.toThrow("imported again");
    expect((await tally.rows.list()).map((r) => r.amountHome).sort()).toEqual([-40, 41]);

    const other = await tally.rows.remove([(await tally.rows.list()).find((r) => r.amountHome === 41)!.id]);
    await tally.undo(other.batch);
    await tally.import([line("i2", "Savings", "2026-11-05", "Own transfer", 40)]);
    await tally.run();
    const gone = await tally.rows.remove([ids[0]!]);
    await tally.import([line("o2", "Main", "2026-11-05", "Own transfer", -40)]);
    await tally.run();
    await expect(tally.undo(gone.batch)).rejects.toThrow("belongs to another line");
  });

  it("a settle-up from a shared account is no question when its other side is taken back", async () => {
    const tally = await start();
    await tally.tell({
      rules: [
        { id: "settle", when: { account: "Shared", name: "settle" }, then: { kind: "Spend", category: "Food", about: "settlement" } },
        { id: "own", when: { name: "own transfer" }, then: { kind: "Move" } },
      ],
    });
    const inn = line("i", "Main", "2026-11-05", "Own transfer", 40);
    const { ids } = await tally.import([line("o", "Shared", "2026-11-05", "Settle up", -40), inn]);
    await tally.run();
    expect(await tally.rows.get(ids[0]!)).toMatchObject({ matched: true, needsReview: false });
    await tally.rows.remove([ids[1]!]);
    expect(await tally.rows.get(ids[0]!)).toMatchObject({ matched: false, needsReview: false });
    await tally.import([inn]);
    await tally.run();
    expect((await tally.rows.list()).map((r) => [r.matched, r.needsReview])).toEqual([[true, false], [true, false]]);
  });

  it("a payment someone owes you for stays, and so does everything else asked for with it", async () => {
    const tally = await start();
    const { ids } = await tally.import([line("a", "Main", "2026-11-05", "Dinner", -60), line("b", "Main", "2026-11-06", "Kiosk", -5)]);
    await tally.run();
    const robin = await tally.people.create({ name: "Robin", relation: "friend" });
    await tally.debts.split(ids[0]!, { people: [{ personId: robin.id, weight: 1 }], myWeight: 1 });
    await expect(tally.rows.remove(ids)).rejects.toThrow(/"Dinner".*Take it off their balance first/);
    await expect(tally.rows.remove(["11111111-1111-4111-8111-111111111111"])).rejects.toThrow("not found");
    expect(await tally.rows.list()).toHaveLength(2);
  });

  it("a receipt on it waits for its payment again", async () => {
    const tally = await start();
    const { ids } = await tally.import([line("a", "Main", "2026-11-05", "Market", -30)]);
    const doc = "22222222-2222-4222-8222-222222222222";
    await tally.store.apply([
      { op: "addFact", fact: { id: doc, type: "document", source: "test", externalId: "r1", date: "2026-11-05", amount: null, currency: "EUR", data: { store: "Market", total: 30, items: [{ id: "i1", item: "Tea", price: 30, subCategory: "Food" }] } } },
      { op: "judge", judgment: { of: doc, field: "entry", value: ids[0], by: "you" } },
    ]);
    const { batch } = await tally.rows.remove(ids);
    expect((await tally.receipts.waiting()).length).toBe(1);
    await tally.undo(batch);
    expect((await tally.receipts.waiting()).length).toBe(0);
    expect((await tally.rows.get(ids[0]!))!.receiptItems).toBe(1);
  });

  it("one payment by hand is a row like any other", async () => {
    const tally = await start();
    const cash = await tally.rows.add({ account: "Main", date: "2026-11-05", name: " Flea market ", amount: -8 });
    expect(cash).toMatchObject({ name: "Flea market", amountHome: -8, kind: null, needsReview: true });
    await tally.run();
    expect(await tally.rows.get(cash.id)).toMatchObject({ kind: "Spend", category: "Food", needsReview: false });
    await expect(tally.rows.add({ account: "Main", date: "5.11.2026", name: "X", amount: -8 })).rejects.toThrow("not a YYYY-MM-DD date");
    await expect(tally.rows.add({ account: "Nope", date: "2026-11-05", name: "X", amount: -8 })).rejects.toThrow('Unknown account "Nope"');
    await expect(tally.rows.add({ account: "Main", date: "2026-11-05", name: " ", amount: -8 })).rejects.toThrow("name");
  });
});
