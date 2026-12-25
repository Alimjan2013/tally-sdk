/** What a payment cost and what people owe for it move together, and two runs at once decide a row once. */
import { describe, expect, it } from "vitest";
import { dbStore } from "../src/core/db/core";
import { neonStore } from "../src/core/db/neon-store";
import { runPipeline, runStep } from "../src/core/pipeline";
import { myAmount } from "../src/core/report";
import { movements, type BalanceRow } from "../src/core/balances";
import { acc } from "../src/core/accounts";
import { Changed, type Store } from "../src/core/store";
import { thingInsert } from "../src/core/view";
import { createTally, memoryStore } from "../src/index";
import { csv } from "../src/sources/public";
import { testDb } from "./helpers/pglite";

const cols = { account: "Card", date: "Date", amount: "Amount", text: "Text" };
const file = (...lines: string[]) => csv(["Date,Text,Amount", ...lines].join("\n"), cols);
const spendRule = { id: "spend", when: { direction: "out" as const }, then: { kind: "Spend" as const, category: "Food" } };

async function setup(store: Store = memoryStore(), account: Record<string, unknown> = {}) {
  const tally = createTally({ store, today: () => "2026-12-10" });
  await tally.tell({ accounts: [{ name: "Card", ...account }, { name: "Savings", kind: "savings" }], categories: ["Food"], rules: [spendRule], people: [{ name: "Matti Korhonen", relation: "friend", aliases: ["MATTI KORHONEN"] }, { name: "Liisa Laine", relation: "friend", aliases: [] }] });
  const people = (await tally.people.list()) as { id: string; name: string }[];
  const id = (n: string) => people.find((p) => p.name.startsWith(n))!.id;
  const row = async (name: string) => (await tally.rows.list()).find((r) => r.name === name)!;
  const owes = async (n: string) => (await tally.debts.balances()).find((b) => b.personId === id(n))?.owes ?? 0;
  return { tally, id, row, owes };
}

describe("a split payment", () => {
  const split = async (account = {}) => {
    const s = await setup(memoryStore(), account);
    await s.tally.import(file("2026-12-01,Dinner,-100"));
    await s.tally.run();
    const dinner = (await s.row("Dinner")).id;
    await s.tally.debts.split(dinner, { people: [{ personId: s.id("Matti"), weight: 1 }], myWeight: 1 });
    return { ...s, dinner };
  };

  it("a joint account's bill is split whole: they owe their part of all of it, you half of the rest", async () => {
    const own = await split();
    expect([-myAmount(await own.row("Dinner")), await own.owes("Matti")]).toEqual([50, 50]);
    const joint = await split({ share: 0.5 });
    expect([-myAmount(await joint.row("Dinner")), await joint.owes("Matti")]).toEqual([25, 50]);
    await joint.tally.debts.split(joint.dinner, { people: [], myWeight: 1 });
    expect([(await joint.row("Dinner")).share, await joint.owes("Matti")]).toEqual([0.5, 0]);
  });

  it("can't get another share or kind behind the split's back", async () => {
    const { tally, dinner, row, owes } = await split();
    await expect(tally.rows.update(dinner, { share: 1 })).rejects.toThrow("split with Matti");
    await expect(tally.rows.update(dinner, { kind: "Move" })).rejects.toThrow("split with Matti");
    await tally.rows.update(dinner, { category: "Food", notes: "birthday" }); // the rest is free
    expect([(await row("Dinner")).share, await owes("Matti")]).toEqual([0.5, 50]);
  });

  it("a refund can be split too: they owe you less", async () => {
    const { tally, id, row, owes } = await split();
    await tally.import(file("2026-12-03,Dinner refund,40"));
    await tally.run();
    const back = await row("Dinner refund");
    await tally.rows.update(back.id, { kind: "Spend", category: "Food" });
    await tally.debts.split(back.id, { people: [{ personId: id("Matti"), weight: 1 }], myWeight: 1 });
    expect([myAmount(await row("Dinner refund")), await owes("Matti")]).toEqual([20, 30]);
  });
});

describe("whose money a payment is", () => {
  it("given to someone else and taken back, the row is as it was before both", async () => {
    const { tally, id, row, owes } = await setup();
    await tally.import(file("2026-12-01,Cash out,-60"));
    await tally.run();
    const r = await row("Cash out");
    await tally.debts.assign(r.id, id("Matti"));
    const { id: debt } = await tally.debts.assign(r.id, id("Liisa"));
    expect([await owes("Matti"), await owes("Liisa")]).toEqual([0, 60]);
    await tally.debts.remove(debt);
    expect([await owes("Matti"), await owes("Liisa")]).toEqual([0, 0]);
    expect(await row("Cash out")).toMatchObject({ kind: "Spend", category: "Food" });
  });
});

describe("a rule you add later", () => {
  it("reaches the rows still waiting, never the ones you answered", async () => {
    const { tally, row } = await setup();
    await tally.import(file("2026-12-01,Employer Oy,3000", "2026-12-02,Robin,20"));
    await tally.run();
    expect(await row("Employer Oy")).toMatchObject({ needsReview: true });
    await tally.rows.update((await row("Robin")).id, { kind: "Spend", category: "Food" });
    expect(await row("Robin")).toMatchObject({ needsReview: false }); // an answer settles it
    await tally.tell({ rules: [{ id: "pay", when: { name: "employer|robin" }, then: { kind: "Earn", category: "Salary" } }, spendRule] });
    await tally.run();
    expect(await row("Employer Oy")).toMatchObject({ kind: "Earn", needsReview: false });
    expect(await row("Robin")).toMatchObject({ kind: "Spend" });
  });
});

describe("two runs at once", () => {
  for (const [name, make] of [["memory", async () => memoryStore()], ["Postgres", async () => dbStore(await testDb())]] as const)
    it(`book a repayment once (${name})`, async () => {
      const store = await make();
      const { tally, id, owes } = await setup(store);
      await tally.import(file("2026-12-01,Dinner,-100", "2026-12-04,Matti Korhonen,50", "2026-12-05,Unrelated,-7"));
      await runPipeline(store, { steps: ["rules"], today: "2026-12-10" });
      const dinner = (await tally.rows.list()).find((r) => r.name === "Dinner")!;
      await tally.debts.split(dinner.id, { people: [{ personId: id("Matti"), weight: 1 }], myWeight: 1 });
      // The second run read the ledger before the first one wrote.
      let first = true;
      const late: Store = {
        ...store,
        load: async () => {
          const core = await store.load();
          if (first) {
            first = false;
            await runStep(store, "settle", { today: "2026-12-10" });
          }
          return core;
        },
      };
      await runStep(late, "settle", { today: "2026-12-10" });
      expect(await owes("Matti")).toBe(0);
      const core = await store.load();
      await store.apply([{ op: "judge", judgment: { of: dinner.id, field: "notes", value: "a", by: "you" } }]);
      await expect(store.apply([{ op: "judge", judgment: { of: dinner.id, field: "notes", value: "b", by: "rule" } }], core)).rejects.toThrow(Changed);
      expect((await tally.rows.list()).find((r) => r.name === "Dinner")!.notes).toBe("a");
    }, 20_000);

  it("the database refuses a second person on one payment", async () => {
    const db = await testDb();
    const a = (await neonStore(db).people.create({ name: "Matti Korhonen" } as any)) as any;
    const debt = () => dbStore(db).apply([{ op: "judge", judgment: { subject: "person", of: a.id, field: "debt", value: { kind: "repaid", amount: -5, txn: "x" }, by: "settle" } }]);
    await debt();
    await expect(debt()).rejects.toThrow("already");
  });
});

describe("a transfer whose other side comes later", () => {
  it("is paired then, and no longer counts as saved or as a question", async () => {
    const store = memoryStore();
    const tally = createTally({ store, today: () => "2026-12-10" });
    await tally.tell({ accounts: [{ name: "Card" }, { name: "Bank" }, { name: "Depot", kind: "savings" } as any], rules: [{ id: "own", when: { name: "own account" }, then: { kind: "Move" } }] } as any);
    // With no other side, it went to savings.
    await store.apply([thingInsert({ type: "rule", key: "gone", name: "gone", data: { list: "unpaired", order: 0, when: { name: "own account" }, then: { kind: "Move", to: "Depot" } } })]);
    await tally.import(file("2026-12-01,Own account,-200"));
    await tally.run();
    expect((await tally.rows.list())[0]).toMatchObject({ kind: "Move", to: "Depot" });
    await tally.import(csv("Date,Text,Amount\n2026-12-02,Own account,200", { ...cols, account: "Bank" }));
    await tally.run();
    const rows = await tally.rows.list();
    expect(rows.map((r) => [r.kind, r.to, r.needsReview])).toEqual([["Move", null, false], ["Move", null, false]]);
    expect(rows.map((r) => r.notes)).toEqual(["", ""]);
  });
});

describe("balances", () => {
  const base: BalanceRow = { date: "2026-12-01", account: "Bank", name: "To savings", amount: -100, currency: "EUR", fee: 0, importId: "1", kind: "Move", to: "Dollars", amountHome: -100 };
  const accounts = [acc({ name: "Bank", ledger: true, balance: true }), acc({ name: "Dollars", balance: true, currency: "USD" })];
  it("a move into an account in another currency is worth that day's rate there, or waits for your next balance", () => {
    expect(movements(base, accounts, { EUR: 1, USD: 1.2 })).toContainEqual({ account: "Dollars", amount: 120, converted: true });
    expect(movements(base, accounts, { EUR: 1 }).map((m) => m.account)).toEqual(["Bank"]);
  });
  it("don't change when you write your own note on a row", async () => {
    const { tally, row } = await setup(memoryStore(), { ledger: true, balance: true });
    await tally.balances.addSnapshot({ account: "Card", date: "2026-11-30", balance: 500, currency: "EUR", source: "Manual", expected: null, gap: null, note: "" });
    await tally.import(file("2026-12-01,Lunch,-20"));
    await tally.run();
    const card = async () => (await tally.balances.summary("2026-12-10", (async () => Response.json({ rates: {} })) as any)).summary.accounts.find((a) => a.account === "Card")!.balance;
    const before = await card();
    await tally.rows.update((await row("Lunch")).id, { notes: "Rainy Day with Liisa" });
    expect([before, await card()]).toEqual([480, 480]);
  });
});
