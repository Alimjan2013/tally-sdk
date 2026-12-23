import { describe, expect, it } from "vitest";
import { DEMO_ACCOUNTS } from "../src/core/demo";
import { isJoint, ledgerTargets, shareOf, targetOf, validateAccount } from "../src/core/accounts";
import { neonStore } from "../src/core/db/neon-store";
import { addUser } from "../src/core/users";
import { testDb } from "./helpers/pglite";

describe("accounts as data", () => {
  it("a new user has no accounts; the ones they add are theirs", async () => {
    const db = await testDb();
    const bea = neonStore(db.as((await addUser(db.root, "bea@x.test")).id));
    expect(await bea.accounts.list()).toEqual([]);
    const shared = validateAccount({ name: "Our account", joint: true, source: "statement", pockets: ["Kids"] });
    if (typeof shared === "string") throw new Error(shared);
    await bea.accounts.save(shared);
    await bea.accounts.save(validateAccount({ name: "Savings", kind: "savings", ledger: false, source: "deposits" }) as any);
    const list = await bea.accounts.list();
    expect(list.map((a) => [a.name, a.share, a.joint, a.balance, a.ledger])).toEqual([
      ["Our account", 0.5, true, true, true],
      ["Savings", 1, false, true, false],
    ]);
    expect(list[0].pockets).toEqual(["Kids"]);
    // Changing an account keeps its place.
    await bea.accounts.save({ ...list[0], note: "With Sam" });
    expect((await bea.accounts.list()).map((a) => [a.name, a.note])).toEqual([["Our account", "With Sam"], ["Savings", ""]]);
  });

  it("checks what you type", () => {
    expect(validateAccount({ name: "" })).toMatch(/name/);
    expect(validateAccount({ name: "X", share: 2 })).toMatch(/share/);
    expect(validateAccount({ name: "X", kind: "crypto" })).toMatch(/kind/);
    expect(validateAccount({ name: "X", source: "magic" })).toMatch(/source/);
  });

  it("answers share and joint from the accounts it is given", () => {
    expect(shareOf("Our Home", DEMO_ACCOUNTS)).toBe(0.5);
    expect(shareOf("Business", DEMO_ACCOUNTS)).toBe(1);
    expect(shareOf("Unknown", DEMO_ACCOUNTS)).toBe(1);
    expect(isJoint("Our Home", DEMO_ACCOUNTS)).toBe(true);
    expect(isJoint("Our Home", [])).toBe(false);
    const mine = [{ ...DEMO_ACCOUNTS[0], name: "Household", share: 0.4, joint: true }];
    expect(shareOf("Household", mine)).toBe(0.4);
    expect(isJoint("Household", mine)).toBe(true);
    expect(ledgerTargets(DEMO_ACCOUNTS)).toEqual(["Everyday", "Business", "Our Home", "Travel Money", "Fixed Term"]);
    expect(targetOf("Everyday · Savings")).toEqual({ account: "Everyday", pocketNote: "Everyday Savings" });
    expect(targetOf("Travel Money")).toEqual({ account: "Travel Money", pocketNote: null });
  });
});
