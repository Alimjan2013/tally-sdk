import { describe, expect, it } from "vitest";
import { createTally, memoryStore } from "../src/index";
import { classify } from "./helpers/classify";
import { storeOf, testDb } from "./helpers/db";
import { tellTally } from "./helpers/know";
import type { RawRow } from "../src/core/types";

const raw = (name: string, amount: number, extra: Partial<RawRow> = {}) =>
  ({ importId: name, account: "Everyday", date: "2026-11-02", name, amount, currency: "EUR", amountHome: amount, fee: 0, bankType: "Card Payment", ...extra }) as RawRow;

describe("what you told tally is data, not code", () => {
  it("a new user has no rules: every row asks, nothing is guessed", async () => {
    const know = await storeOf(await testDb({ empty: true })).know();
    expect(know).toMatchObject({ rules: [], unpaired: [], categories: [], savings: [], accounts: [] });
    expect(classify(raw("Greengrocer", -5), know)).toMatchObject({ kind: "Spend", category: null, needsReview: true });
  });

  it("your rules and people decide, and a rule you add is used on the next import", async () => {
    const db = await testDb();
    const store = storeOf(db);
    // The test owner's rules are its data (test/helpers/know.ts); names come from the people you add.
    await store.store.apply([{ op: "putThing", thing: { type: "person", name: "Me", data: { relation: "me", aliases: ["Matti Meikalainen"] } } }]);
    const know = await store.know();
    expect(classify(raw("Greengrocer Central", -5), know)).toMatchObject({ category: "Groceries", needsReview: false });
    expect(classify(raw("Transfer to MEIKALAINEN MATTI", -50, { bankType: "Transfer" }), know)).toMatchObject({ kind: "Move", notes: "Own account" });
    expect(classify(raw("Payment from EXAMPLE EMPLOYER OY", 3000, { account: "Business", bankType: "" }), know)).toMatchObject({ kind: "Earn", category: "Salary" });

    await store.store.apply([{ op: "putThing", thing: { type: "rule", key: "kiosk", name: "kiosk", data: { list: "category", order: -1, pattern: "kiosk", category: "Snacks" } } }]);
    expect(classify(raw("Kiosk 24", -2), await store.know())).toMatchObject({ category: "Snacks" });
  });

  it("\"Into savings\" picks the account from your savings words", async () => {
    const db = await testDb();
    const store = storeOf(db);
    await store.import([{ ...raw("To EUR Savings Vault", -20, { bankType: "Transfer" }), kind: "Move", category: null, share: 1, needsReview: true } as any]);
    const [t] = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(await store.rows.update(t.id, { kind: "Move", to: "@savings" })).toMatchObject({ to: "Rainy Day" });
  });
});

describe("what a category is to you", () => {
  it("is set in your data, and one answer belongs to one category", async () => {
    const db = await testDb({ empty: true });
    const store = storeOf(db);
    await store.categories.save("Presents", { answer: "gift", apart: true });
    await store.categories.save("Gifts", { answer: "gift" });
    const tags = (await store.know()).tags!;
    expect(tags.answers).toEqual({ gift: "Gifts" });
    expect(tags.apart).toEqual(["Presents"]);
    await store.categories.save("Presents", { apart: false, everyday: true });
    expect((await store.know()).tags).toMatchObject({ apart: [], everyday: ["Presents"] });
  });
});

describe("renaming a category", () => {
  it("also renames what money with a person was for", async () => {
    const store = memoryStore();
    const tally = createTally({ store, today: () => "2026-12-10" });
    await tally.tell({ accounts: [{ name: "Main" }], categories: ["Gifts"], rules: [{ id: "robin", when: { name: "robin" }, then: { kind: "Move", to: "person" } }] });
    const { id } = await tally.rows.add({ account: "Main", date: "2026-12-01", name: "Robin", amount: -50 });
    await tally.places.answer([id], { as: "spent", category: "Gifts" });
    await tally.categories.rename("Gifts", "Presents");
    expect((await store.load()).judgments.filter((j) => j.field === "place").at(-1)!.value).toMatchObject({ category: "Presents" });
  });

  it("moves rows, rules and role to the new name; merging keeps the target's role; undo puts rows back", async () => {
    const db = await testDb({ empty: true });
    const store = storeOf(db);
    await store.categories.save("Gym", { everyday: true });
    await store.categories.save("Health", { apart: true });
    await store.store.apply([{ op: "putThing", thing: { type: "rule", key: "gym", name: "gym", data: { list: "category", order: 0, pattern: "gym", category: "Gym" } } }]);
    await store.rules.save({ merchant: "fitbox", kind: "Spend", category: "Gym", share: null });
    await store.import([
      { ...raw("Fitbox", -30), kind: "Spend", category: "Gym", share: 1, needsReview: false },
      { ...raw("Clinic", -60), kind: "Spend", category: "Health", share: 1, needsReview: false },
    ] as any);
    const before = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    const total = before.reduce((s, r) => s + (r.amountHome ?? 0), 0);

    const done = await store.categories.rename("Gym", "Health");
    expect(done.rows).toBe(1);
    const after = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(after.map((r) => r.category)).toEqual(["Health", "Health"]);
    expect(after.reduce((s, r) => s + (r.amountHome ?? 0), 0)).toBe(total);
    const know = await store.know();
    expect(know.categories).toContainEqual(["gym", "Health"]);
    expect(know.tags).toMatchObject({ apart: ["Health"], everyday: [] });
    expect((await store.rules.list()).find((r) => r.merchant === "fitbox")?.category).toBe("Health");

    await store.store.apply([{ op: "undoBatch", batch: done.batch }]);
    const undone = await store.rows.list({ from: "2026-11-01", to: "2026-11-30" });
    expect(undone.find((r) => r.name === "Fitbox")?.category).toBe("Gym");
  });
});

describe("Settings › Rules", () => {
  it("lists every rule in words, turns one off and moves one", async () => {
    const db = await testDb({ empty: true });
    await tellTally(storeOf(db), { me: ["Robin Example"] });
    const store = storeOf(db);
    const all = await store.rules.items();
    expect(new Set(all.map((r) => r.list))).toEqual(new Set(["row", "unpaired", "category", "savings"]));
    const broker = all.find((r) => r.list === "unpaired" && r.when.includes("broker"))!;
    expect(broker).toMatchObject({ on: true, then: "Move to Index Funds", order: 0 });
    // Off: it no longer decides anything.
    await store.rules.setItem(broker.id, { on: false });
    expect((await store.know()).unpaired.map((r) => r.when.name)).not.toContain("broker");
    // Down one: the next rule comes first.
    await store.rules.setItem(broker.id, { on: true, move: "down" });
    const after = (await store.rules.items()).filter((r) => r.list === "unpaired");
    expect(after.map((r) => r.order)).toEqual(after.map((_, i) => i));
    expect(after[1].id).toBe(broker.id);
    expect((await store.know()).unpaired[1].when.name).toBe("broker");
    // At the top already: moving up keeps it there.
    expect(await store.rules.setItem(after[0].id, { move: "up" })).toMatchObject({ order: 0 });
    expect(await store.rules.setItem(crypto.randomUUID(), { on: false })).toBeNull();
  });
});

describe("the words of a category rule", () => {
  const tellWords = async (pattern: string) => {
    const tally = createTally({ store: memoryStore(), today: () => "2026-11-30" });
    await tally.tell({ accounts: [{ name: "Main" }], categoryRules: [{ pattern, category: "Groceries" }], rules: [{ id: "shop", when: {}, then: { kind: "Spend", category: "@merchant", review: "noCategory" } }] });
    return tally;
  };

  it("come one by one, with what the rule means, and a row rule comes with its parts", async () => {
    const tally = await tellWords("kiosk|corner (shop|store)|[a|b]x\\|y");
    const [row, words] = await tally.rules.items();
    expect(row).toMatchObject({ rule: { when: {}, then: { kind: "Spend", category: "@merchant" } } });
    expect(words).toMatchObject({ into: "Groceries", words: ["kiosk", "corner (shop|store)", "[a|b]x\\|y"] });
  });

  it("can be taken out and put back: new lines follow, and one that would match everything is refused", async () => {
    const tally = await tellWords("kiosk|greengrocer");
    const id = (await tally.rules.items()).find((r) => r.words)!.id;
    const of = async (name: string) => classify(raw(name, -5), await tally.know());
    await tally.rules.setItem(id, { words: ["greengrocer"] });
    expect(await of("Kiosk")).toMatchObject({ category: null, needsReview: true });
    expect(await of("Greengrocer")).toMatchObject({ category: "Groceries", needsReview: false });
    await tally.rules.setItem(id, { words: ["kiosk", "greengrocer"] });
    expect(await of("Kiosk")).toMatchObject({ category: "Groceries" });
    for (const words of [[], [" "], ["a|b"], ["x*"], ["(a"]]) await expect(tally.rules.setItem(id, { words }), words.join()).rejects.toThrow();
    await expect(tally.rules.setItem((await tally.rules.items()).find((r) => !r.words)!.id, { words: ["a"] })).rejects.toThrow("Only a category");
  });
});

describe("a word moved to another category", () => {
  const setUp = async () => {
    const tally = createTally({ store: memoryStore(), today: () => "2026-11-30" });
    await tally.tell({
      accounts: [{ name: "Main" }],
      categoryRules: [{ pattern: "ride eats|diner", category: "Eating out" }, { pattern: "ride|cloud|cloud store", category: "Travel" }, { pattern: "garden", category: "Home" }],
      rules: [{ id: "shop", when: {}, then: { kind: "Spend", category: "@merchant", review: "noCategory" } }],
    });
    const of = async (name: string) => classify(raw(name, -5), await tally.know()).category;
    const ruleWith = async (w: string) => (await tally.rules.items()).find((r) => r.on && r.words?.includes(w))!;
    return { tally, of, ruleWith };
  };

  it("takes its lines along and leaves every other word as it was", async () => {
    const { tally, of, ruleWith } = await setUp();
    await tally.rules.moveWord((await ruleWith("ride")).id, "ride", "Work");
    expect([await of("Ride"), await of("Ride Eats"), await of("Cloud"), await of("Garden")]).toEqual(["Work", "Eating out", "Travel", "Home"]);
    // "cloud" stays behind and would catch it: then the moved word goes first.
    await tally.rules.moveWord((await ruleWith("cloud store")).id, "cloud store", "Shopping");
    expect([await of("Cloud Store"), await of("Cloud")]).toEqual(["Shopping", "Travel"]);
  });

  it("can be undone, also when it was the only word", async () => {
    const { tally, of, ruleWith } = await setUp();
    const was = await ruleWith("garden");
    const { made } = (await tally.rules.moveWord(was.id, "garden", "Hobby"))!;
    expect(await of("Garden")).toBe("Hobby");
    await tally.rules.setItem(was.id, { words: was.words!, on: true });
    await tally.rules.setItem(made, { on: false });
    expect(await of("Garden")).toBe("Home");
    expect(await tally.rules.moveWord(was.id, "nothing", "Hobby")).toBeNull();
    await expect(tally.rules.moveWord(was.id, "garden", " ")).rejects.toThrow("Choose a category");
  });
});

describe("telling tally your rules again", () => {
  it("replaces your list, and leaves the rules and answers of an account a bill brought", async () => {
    const tally = createTally({ store: memoryStore(), today: () => "2026-11-30" });
    const mine = (id: string) => ({ id, when: { direction: "out" as const }, then: { kind: "Spend" as const } });
    await tally.accounts.open("Wallet", "CNY");
    await tally.accounts.answer("Wallet", { "red-packet-out": "Gifts" });
    await tally.tell({ accounts: [{ name: "Main" }], rules: [mine("first"), mine("second")] });
    const on = async () => (await tally.rules.items()).filter((r) => r.on).map((r) => r.id);
    const before = await on();
    await tally.tell({ rules: [mine("first")] });
    expect(before.length - (await on()).length).toBe(1);
    expect(before.length).toBeGreaterThan(10);
  });
});
