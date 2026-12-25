import { describe, expect, it } from "vitest";
import { testDb } from "./helpers/pglite";
import { OWNER_ID } from "../src/core/db/client";
import { addUser } from "../src/core/users";
import {
  addCost, addMember, addPayment, asGuest, createShareLink, deleteCost, updateCost, GroupError, loadGroup, removeMember, resolveShare, revokeShareLinks, setMember, startGroup,
} from "../src/core/db/groups";

async function setup() {
  const db = await testDb({ empty: true });
  const [{ id: event }] = await db.query("insert into things (type, name, data) values ('event', 'Rome', '{\"kind\":\"trip\",\"start\":\"2026-12-08\",\"end\":\"2026-12-13\",\"notes\":\"Old town flat\"}') returning id");
  const [{ id: other }] = await db.query("insert into things (type, name, data) values ('event', 'Secret', '{\"kind\":\"trip\"}') returning id");
  await startGroup(db, event, "Robin", 3);
  await startGroup(db, other, "Robin", 2);
  return { db, event, other };
}

describe("share links", () => {
  it("open one event, show its name and dates, and stop working when revoked or expired", async () => {
    const { db, event } = await setup();
    const token = await createShareLink(db, event);
    expect(await resolveShare(db.root, token)).toMatchObject({ ownerId: OWNER_ID, eventId: event, canEdit: true, name: "Rome", start: "2026-12-08", notes: "Old town flat", currency: "EUR" });
    expect(await resolveShare(db.root, token + "x")).toBeNull();
    const old = await createShareLink(db, event, { expiresAt: "2020-01-01T00:00:00Z" });
    expect(await resolveShare(db.root, old)).toBeNull();
    expect(await revokeShareLinks(db, event)).toBe(2);
    expect(await resolveShare(db.root, token)).toBeNull();
    // Only the hash is stored.
    const rows = await db.query("select token_hash from event_links");
    expect(rows.every((r) => r.token_hash !== token && /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
  });

  it("a guest sees and writes only that one event, and nothing else of the owner", async () => {
    const { db, event, other } = await setup();
    await db.query("insert into facts (type, date, amount, data) values ('bank', '2026-12-09', -480, '{\"bankText\":\"BOOKING.COM\"}')");
    const g = asGuest(db.root, OWNER_ID, event);
    const mine = await loadGroup(g, event);
    expect(mine.members.map((m) => m.name)).toEqual(["Robin", "Person 2", "Person 3"]);
    // The other event: nothing, and no writing into it.
    expect((await loadGroup(g, other)).members).toEqual([]);
    await expect(g.query("insert into group_members (event_id, name) values ($1, 'x')", [other])).rejects.toThrow(/row-level security/);
    // Nothing else of the owner's.
    for (const t of ["facts", "judgments", "things", "event_links", "users"]) await expect(g.query(`select * from ${t}`), t).rejects.toThrow(/permission denied/);
    // Another owner's same-looking event id: nothing.
    const bea = (await addUser(db.root, "bea@x.test")).id;
    expect((await loadGroup(asGuest(db.root, bea, event), event)).members).toEqual([]);
    // Deleting is not a guest's: only marking deleted.
    await expect(g.query("delete from group_costs")).rejects.toThrow(/permission denied/);
  });
});

describe("a shared event's costs", () => {
  it("the database itself keeps a guest to the page's columns, off bank rows, and inside its event", async () => {
    const { db, event, other } = await setup();
    const g = asGuest(db.root, OWNER_ID, event);
    const [me, p2] = (await loadGroup(db, event)).members.map((m) => m.id);
    const stranger = (await loadGroup(db, other)).members[1].id;
    // The owner's columns: not writable by a guest, whatever the route does.
    await expect(g.query("update group_members set is_owner = true where id = $1", [p2])).rejects.toThrow(/permission denied/);
    await expect(g.query("update group_members set person_id = gen_random_uuid() where id = $1", [p2])).rejects.toThrow(/permission denied/);
    await expect(g.query("insert into group_costs (event_id, title, cents, paid_by, split, fact_id) values ($1, 'x', 100, $2, '{}', gen_random_uuid())", [event, p2])).rejects.toThrow(/permission denied/);
    // A cost that is the owner's bank row: a guest's update changes nothing.
    const cost = await addCost(db, event, { title: "Villa", cents: 30000, paidBy: me, split: { by: "weights", weights: { [me]: 1, [p2]: 1 } } }, null, { factId: crypto.randomUUID() });
    expect(await g.query("update group_costs set cents = 1 where id = $1 returning id", [cost])).toEqual([]);
    expect((await loadGroup(db, event)).costs[0].cents).toBe(30000);
    // A payer from another event is refused by the database, even for the owner.
    await expect(db.query("insert into group_costs (event_id, title, cents, paid_by, split) values ($1, 'x', 100, $2, '{}')", [event, stranger])).rejects.toThrow(/foreign key/);
    // The page's own writes still work.
    await addCost(g, event, { title: "Food", cents: 600, paidBy: p2, split: { by: "weights", weights: { [me]: 1, [p2]: 1 } } }, p2);
    await addPayment(g, event, { from: p2, to: me, cents: 300 }, p2);
    await addMember(g, event, "Mika", p2);
  });

  it("adds, edits and deletes costs with a log, and settles", async () => {
    const { db, event } = await setup();
    const g = asGuest(db.root, OWNER_ID, event);
    const [robin, p2, p3] = (await loadGroup(g, event)).members.map((m) => m.id);
    const all = { [robin]: 1, [p2]: 1, [p3]: 1 };
    await addCost(db, event, { title: "Hotel", cents: 30000, paidBy: robin, split: { by: "weights", weights: all } }, null, { factId: crypto.randomUUID() });
    const car = await addCost(g, event, { title: "Car", cents: 9000, paidBy: p2, split: { by: "weights", weights: all } }, p2);
    const claim = await addCost(g, event, { title: "Taxi", cents: 3000, paidBy: robin, split: { by: "weights", weights: all } }, p3);
    let grp = await loadGroup(g, event);
    expect(grp.costs.find((c) => c.id === claim)!.waiting).toBe(true);
    expect(grp.balances.map((b) => b.net)).toEqual([19000, -5000, -14000]);
    await updateCost(g, event, car, { title: "Rental car", cents: 9600 }, p2);
    grp = await loadGroup(g, event);
    expect(grp.costs.find((c) => c.id === car)).toMatchObject({ title: "Rental car", cents: 9600, paidBy: p2 });
    expect(grp.balances.map((b) => b.net)).toEqual([18800, -4600, -14200]);
    await deleteCost(g, event, car, p2);
    grp = await loadGroup(g, event);
    expect(grp.costs).toHaveLength(2);
    expect(grp.log.map((l) => l.action)).toEqual(["cost.delete", "cost.edit", "cost.add", "cost.add", "cost.add", "member.add", "member.add", "member.add"]);
    // Between friends a payment settles at once; to the owner it waits for the bank.
    const friends = await addPayment(g, event, { from: p3, to: p2, cents: 500 }, p3);
    expect((await loadGroup(g, event)).payments.find((p) => p.id === friends)!.waiting).toBe(false);
    await addMember(g, event, "Mika", p3);
    const pay = await addPayment(g, event, { from: p3, to: robin, cents: 1000 }, p3);
    grp = await loadGroup(g, event);
    expect(grp.payments.find((p) => p.id === pay)!.waiting).toBe(true);
  });

  it("refuses costs that don't add up or name strangers", async () => {
    const { db, event, other } = await setup();
    const [robin, p2] = (await loadGroup(db, event)).members.map((m) => m.id);
    const stranger = (await loadGroup(db, other)).members[1].id;
    await expect(addCost(db, event, { title: "X", cents: 100, paidBy: robin, split: { by: "amounts", amounts: { [robin]: 50 } } }, null)).rejects.toThrow(GroupError);
    await expect(addCost(db, event, { title: "X", cents: 100, paidBy: robin, split: { by: "weights", weights: { [stranger]: 1 } } }, null)).rejects.toThrow(/member/);
    await expect(addCost(db, event, { title: "X", cents: 100, date: "2026-02-31", paidBy: robin, split: { by: "weights", weights: { [p2]: 1 } } }, null)).rejects.toThrow(/a day that exists/);
    await expect(addCost(db, event, { title: "", cents: 100, paidBy: robin, split: { by: "weights", weights: { [p2]: 1 } } }, null)).rejects.toThrow(/title/);
  });

  it("removes only people who took no part; others leave", async () => {
    const { db, event } = await setup();
    const [robin, p2, p3] = (await loadGroup(db, event)).members.map((m) => m.id);
    await addCost(db, event, { title: "Dinner", cents: 900, paidBy: robin, split: { by: "weights", weights: { [robin]: 1, [p2]: 1 } } }, null);
    await expect(removeMember(db, event, p2)).rejects.toThrow(/left/);
    await setMember(db, event, p2, { left: true });
    // A deleted cost still names who paid it.
    await deleteCost(db, event, await addCost(db, event, { title: "Taxi", cents: 100, paidBy: p3, split: { by: "weights", weights: { [robin]: 1 } } }, null), null);
    await expect(removeMember(db, event, p3)).rejects.toThrow(/left/);
    const p4 = await addMember(db, event, "Mika", null);
    await removeMember(db, event, p4);
    const grp = await loadGroup(db, event);
    expect(grp.members.map((m) => [m.name, m.left])).toEqual([["Robin", false], ["Person 2", true], ["Person 3", false]]);
  });
});
