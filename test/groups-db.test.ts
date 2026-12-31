import { describe, expect, it } from "vitest";
import { GroupError } from "../src/core/shared-event";
import { createEventIn } from "../src/sqlite/event";
import { emptyDb } from "./helpers/db";
import { OWNER } from "./helpers/app";

const ROME = { name: "Rome", start: "2026-12-08", end: "2026-12-13", notes: "Old town flat", currency: "EUR" };
async function setup() {
  const db = emptyDb();
  const id = crypto.randomUUID();
  const event = await createEventIn(db, id, OWNER, ROME, "Robin", 3);
  const other = await createEventIn(emptyDb(), crypto.randomUUID(), OWNER, { ...ROME, name: "Secret" }, "Robin", 2);
  return { db, id, event, other };
}

describe("share links", () => {
  it("open one event, say which it is, and stop working when revoked or expired", async () => {
    const { db, id, event, other } = await setup();
    const token = await event.createLink();
    expect(token.startsWith(`${id}.`)).toBe(true);
    expect(await event.openLink(token)).toMatchObject({ canEdit: true });
    expect(await event.openLink(token + "x")).toBeNull();
    expect(await other.openLink(token)).toBeNull();
    expect(await event.openLink(await event.createLink({ expiresAt: "2020-01-01T00:00:00.000Z" }))).toBeNull();
    expect(await event.revokeLinks()).toBe(2);
    expect(await event.openLink(token)).toBeNull();
    // Only the hash is stored.
    const rows = await db.query("select token_hash from links");
    expect(rows.every((r) => !token.includes(r.token_hash) && /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
  });
});

describe("a shared event's costs", () => {
  it("adds, edits and deletes costs with a log, and settles", async () => {
    const { event } = await setup();
    const [robin, p2, p3] = (await event.load()).members.map((m) => m.id);
    const all = { [robin]: 1, [p2]: 1, [p3]: 1 };
    await event.addCost({ title: "Hotel", cents: 30000, paidBy: robin, split: { by: "weights", weights: all } }, null, { factId: crypto.randomUUID() });
    const car = await event.addCost({ title: "Car", cents: 9000, paidBy: p2, split: { by: "weights", weights: all } }, p2);
    const claim = await event.addCost({ title: "Taxi", cents: 3000, paidBy: robin, split: { by: "weights", weights: all } }, p3);
    let grp = await event.load();
    expect(grp.costs.find((c) => c.id === claim)!.waiting).toBe(true);
    expect(grp.balances.map((b) => b.net)).toEqual([19000, -5000, -14000]);
    await event.updateCost(car, { title: "Rental car", cents: 9600 }, p2);
    grp = await event.load();
    expect(grp.costs.find((c) => c.id === car)).toMatchObject({ title: "Rental car", cents: 9600, paidBy: p2 });
    expect(grp.balances.map((b) => b.net)).toEqual([18800, -4600, -14200]);
    await event.deleteCost(car, p2);
    grp = await event.load();
    expect(grp.costs).toHaveLength(2);
    expect(grp.log.map((l) => l.action)).toEqual(["cost.delete", "cost.edit", "cost.add", "cost.add", "cost.add", "member.add", "member.add", "member.add"]);
    // Between friends a payment settles at once; to the owner it waits for the bank.
    const friends = await event.addPayment({ from: p3, to: p2, cents: 500 }, p3);
    expect((await event.load()).payments.find((p) => p.id === friends)!.waiting).toBe(false);
    await event.addMember("Mika", p3);
    const pay = await event.addPayment({ from: p3, to: robin, cents: 1000 }, p3);
    grp = await event.load();
    expect(grp.payments.find((p) => p.id === pay)!.waiting).toBe(true);
  });

  it("refuses costs that don't add up or name strangers", async () => {
    const { event, other } = await setup();
    const [robin, p2] = (await event.load()).members.map((m) => m.id);
    const stranger = (await other.load()).members[1].id;
    await expect(event.addCost({ title: "X", cents: 100, paidBy: robin, split: { by: "amounts", amounts: { [robin]: 50 } } }, null)).rejects.toThrow(GroupError);
    await expect(event.addCost({ title: "X", cents: 100, paidBy: robin, split: { by: "weights", weights: { [stranger]: 1 } } }, null)).rejects.toThrow(/member/);
    await expect(event.addCost({ title: "X", cents: 100, date: "2026-02-31", paidBy: robin, split: { by: "weights", weights: { [p2]: 1 } } }, null)).rejects.toThrow(/a day that exists/);
    await expect(event.addCost({ title: "", cents: 100, paidBy: robin, split: { by: "weights", weights: { [p2]: 1 } } }, null)).rejects.toThrow(/title/);
  });

  it("removes only people who took no part; others leave", async () => {
    const { event } = await setup();
    const [robin, p2, p3] = (await event.load()).members.map((m) => m.id);
    await event.addCost({ title: "Dinner", cents: 900, paidBy: robin, split: { by: "weights", weights: { [robin]: 1, [p2]: 1 } } }, null);
    await expect(event.removeMember(p2)).rejects.toThrow(/left/);
    await event.setMember(p2, { left: true });
    // A deleted cost still names who paid it.
    await event.deleteCost(await event.addCost({ title: "Taxi", cents: 100, paidBy: p3, split: { by: "weights", weights: { [robin]: 1 } } }, null), null);
    await expect(event.removeMember(p3)).rejects.toThrow(/left/);
    const p4 = await event.addMember("Mika", null);
    await event.removeMember(p4);
    const grp = await event.load();
    expect(grp.members.map((m) => [m.name, m.left])).toEqual([["Robin", false], ["Person 2", true], ["Person 3", false]]);
  });
});
