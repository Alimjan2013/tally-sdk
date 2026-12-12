import { describe, expect, it } from "vitest";
import { write } from "../src/core/db/core";
import { neonStore } from "../src/core/db/neon-store";
import { addUser } from "../src/core/users";
import { classify } from "./helpers/classify";
import { testDb } from "./helpers/pglite";
import { tellTally } from "./helpers/know";
import type { RawRow } from "../src/core/types";

const raw = (name: string, amount: number, extra: Partial<RawRow> = {}) =>
  ({ importId: name, account: "Revolut", date: "2026-11-02", name, amount, currency: "EUR", amountEur: amount, fee: 0, bankType: "Card Payment", ...extra }) as RawRow;

describe("what you told tally is data, not code", () => {
  it("a new user has no rules: every row asks, nothing is guessed", async () => {
    const db = await testDb();
    const bea = db.as((await addUser(db.root, "bea@x.test")).id);
    const know = await neonStore(bea).know();
    expect(know).toMatchObject({ rules: [], unpaired: [], categories: [], savings: [], accounts: [] });
    expect(classify(raw("Prisma", -5), know)).toMatchObject({ kind: "Spend", category: null, needsReview: true });
  });

  it("your rules and people decide, and a rule you add is used on the next import", async () => {
    const db = await testDb();
    const store = neonStore(db);
    // The test owner's rules are its data (test/helpers/pglite.ts); names come from the people you add.
    await write(db, [{ text: `insert into things (type, name, data) values ('person', 'Me', '{"relation": "me", "aliases": ["Matti Meikalainen"]}')` }]);
    const know = await store.know();
    expect(classify(raw("Prisma Kamppi", -5), know)).toMatchObject({ category: "Groceries & Food", needsReview: false });
    expect(classify(raw("Transfer to MEIKALAINEN MATTI", -50, { bankType: "Transfer" }), know)).toMatchObject({ kind: "Move", notes: "Own account" });
    expect(classify(raw("Payment from EXAMPLE EMPLOYER OY", 3000, { account: "S-Pankki", bankType: "" }), know)).toMatchObject({ kind: "Earn", category: "Salary" });

    await write(db, [{ text: `insert into things (type, key, name, data) values ('rule', 'kiosk', 'kiosk', '{"list": "category", "order": -1, "pattern": "kiosk", "category": "Snacks"}')` }]);
    expect(classify(raw("Kiosk 24", -2), await store.know())).toMatchObject({ category: "Snacks" });
  });

  it("\"Into savings\" picks the account from your savings words", async () => {
    const db = await testDb();
    const store = neonStore(db);
    await store.importRows([{ ...raw("To EUR Flexible Cash Funds", -20, { bankType: "Transfer" }), kind: "Move", category: null, share: 1, needsReview: true } as any]);
    const [t] = await store.listTxns("2026-11-01", "2026-11-30");
    expect(await store.updateTxn(t.id, { kind: "Move", to: "@savings" })).toMatchObject({ to: "Revolut Savings" });
  });
});

describe("what a category is to you", () => {
  it("is set in your data, and one answer belongs to one category", async () => {
    const db = await testDb({ empty: true });
    const store = neonStore(db);
    await store.saveCategory("Presents", { answer: "gift", apart: true });
    await store.saveCategory("Gifts", { answer: "gift" });
    const tags = (await store.know()).tags!;
    expect(tags.answers).toEqual({ gift: "Gifts" });
    expect(tags.apart).toEqual(["Presents"]);
    await store.saveCategory("Presents", { apart: false, everyday: true });
    expect((await store.know()).tags).toMatchObject({ apart: [], everyday: ["Presents"] });
  });
});

describe("Settings › Rules", () => {
  it("lists every rule in words, turns one off and moves one", async () => {
    const db = await testDb({ empty: true });
    await tellTally(db, { me: ["Robin Example"] });
    const store = neonStore(db);
    const all = await store.listRuleItems();
    expect(new Set(all.map((r) => r.list))).toEqual(new Set(["row", "unpaired", "category", "savings"]));
    const trustly = all.find((r) => r.list === "unpaired" && r.when.includes("trustly"))!;
    expect(trustly).toMatchObject({ on: true, then: "Move to Nordnet", order: 0 });
    // Off: it no longer decides anything.
    await store.setRuleItem(trustly.id, { on: false });
    expect((await store.know()).unpaired.map((r) => r.when.name)).not.toContain("trustly");
    // Down one: the next rule comes first.
    await store.setRuleItem(trustly.id, { on: true, move: "down" });
    const after = (await store.listRuleItems()).filter((r) => r.list === "unpaired");
    expect(after.map((r) => r.order)).toEqual(after.map((_, i) => i));
    expect(after[1].id).toBe(trustly.id);
    expect((await store.know()).unpaired[1].when.name).toBe("trustly");
    // At the top already: moving up keeps it there.
    expect(await store.setRuleItem(after[0].id, { move: "up" })).toMatchObject({ order: 0 });
    expect(await store.setRuleItem(crypto.randomUUID(), { on: false })).toBeNull();
  });
});
