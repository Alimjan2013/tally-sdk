import { beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => {
  const m = await orig<any>();
  return { ...m, neonDb: () => h.db.root };
});
import api from "../src/worker/api";
import { GUEST_WRITES_PER_HOUR, shareRoutes } from "../src/worker/routes/share";
import { neonStore } from "../src/core/db/neon-store";
import { myAmount } from "../src/core/report";
import { OWNER_ID } from "../src/core/db/client";

const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", SHARE_ORIGINS: "https://split.test" } as any;
const owner = (method = "GET", body?: unknown) => ({ method, headers: { Authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const guest = (token: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => ({ method, headers: { "x-share-token": token, "content-type": "application/json", origin: "https://split.test", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
const j = async (r: Response) => ({ status: r.status, body: (await r.json()) as any });

describe("shared event API", () => {
  let event: string;
  let token: string;
  let me: string;
  let p2: string;
  let p3: string;

  beforeAll(async () => {
    h.db = await testDb();
    event = (await j(await api.request("/trips", owner("POST", { name: "Cabin", start: "2026-12-20", end: "2026-12-22", notes: "Lake house" }), env))).body.trip.id;
  });

  it("the owner shares an event and gets a link once", async () => {
    expect((await j(await api.request(`/events/${event}/group`, owner(), env))).body).toEqual({ group: null, links: [], scansThisWeek: 0 });
    const started = await j(await api.request(`/events/${event}/group`, owner("POST", { ownerName: "Me", count: 3 }), env));
    expect(started.body.group.members.map((m: any) => m.name)).toEqual(["Me", "Person 2", "Person 3"]);
    [me, p2, p3] = started.body.group.members.map((m: any) => m.id);
    token = (await j(await api.request(`/events/${event}/links`, owner("POST", { days: 30 }), env))).body.token;
    expect(token.length).toBeGreaterThan(40);
    expect((await j(await api.request(`/events/${event}/group`, owner(), env))).body.links).toHaveLength(1);
  });

  it("another event id, or a bad body, is refused", async () => {
    expect((await api.request(`/events/${crypto.randomUUID()}/group`, owner(), env)).status).toBe(400);
    expect((await api.request(`/events/${event}/group`, owner("POST", { ownerName: "", count: 3 }), env)).status).toBe(400);
    expect((await api.request(`/events/nope/group`, owner(), env)).status).toBe(400);
  });

  it("a guest opens the page with the token, sees no bank ids, and CORS only answers the share host", async () => {
    const r = await shareRoutes.request("/", guest(token), env);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("https://split.test");
    const page = (await r.json()) as any;
    expect(page.event).toMatchObject({ name: "Cabin", notes: "Lake house", currency: "EUR", canEdit: true });
    expect(page.members[0]).not.toHaveProperty("personId");
    const other = await shareRoutes.request("/", guest(token, "GET", undefined, { origin: "https://evil.test" }), env);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    expect((await shareRoutes.request("/", { method: "OPTIONS", headers: { origin: "https://split.test" } }, env)).status).toBe(204);
    expect((await shareRoutes.request("/", guest("x".repeat(43)), env)).status).toBe(404);
  });

  it("guests add people and costs; balances move; the owner's name and bank rows are not theirs", async () => {
    let page = (await j(await shareRoutes.request(`/members/${p2}`, guest(token, "PATCH", { name: "Bea" }, { "x-member": p2 }), env))).body;
    expect(page.members.map((m: any) => m.name)).toEqual(["Me", "Bea", "Person 3"]);
    page = (await j(await shareRoutes.request("/costs", guest(token, "POST", { title: "Groceries", cents: 9000, paidBy: p2, split: { by: "weights", weights: { [me]: 1, [p2]: 1, [p3]: 1 } } }, { "x-member": p2 }), env))).body;
    expect(page.balances.map((b: any) => b.net)).toEqual([-3000, 6000, -3000]);
    expect(page.log[0]).toMatchObject({ memberId: p2, action: "cost.add" });
    expect((await shareRoutes.request(`/members/${me}`, guest(token, "PATCH", { name: "Boss" }), env)).status).toBe(400);
    // A cost the owner paid, added by a guest, waits for the owner's bank row.
    page = (await j(await shareRoutes.request("/costs", guest(token, "POST", { title: "Fuel", cents: 3000, paidBy: me, split: { by: "weights", weights: { [me]: 1, [p3]: 1 } } }), env))).body;
    expect(page.costs.find((c: any) => c.title === "Fuel")).toMatchObject({ waiting: true, bank: false });
    // A cost that is the owner's bank row can't be changed by a guest.
    const fuel = page.costs.find((c: any) => c.title === "Fuel").id;
    await h.db.root.query("update group_costs set fact_id = gen_random_uuid() where id = $1", [fuel]);
    expect((await j(await shareRoutes.request(`/costs/${fuel}`, guest(token, "DELETE"), env))).body.error).toMatch(/owner's bank/);
    expect((await shareRoutes.request("/costs", guest(token, "POST", { title: "x", cents: 0, paidBy: me, split: { by: "weights", weights: {} } }), env)).status).toBe(400);
  });

  it("the owner manages people: someone who took part can only leave", async () => {
    const bea = await j(await api.request(`/events/${event}/members/${p2}`, owner("DELETE"), env));
    expect(bea.body.error).toMatch(/left/);
    expect((await api.request(`/events/${event}/members/${p2}`, owner("PATCH", { left: true }), env)).status).toBe(200);
    const added = (await j(await api.request(`/events/${event}/members`, owner("POST", { name: "Mika" }), env))).body.id;
    expect((await api.request(`/events/${event}/members/${added}`, owner("DELETE"), env)).status).toBe(200);
  });

  it("a locked page reads but can't be changed; a new link of a locked event is locked too; revoked links stop", async () => {
    expect((await j(await api.request(`/events/${event}/lock`, owner("POST"), env))).body.locked).toBe(1);
    expect((await j(await shareRoutes.request("/", guest(token), env))).body.event.canEdit).toBe(false);
    expect((await shareRoutes.request("/members", guest(token, "POST", { name: "Zed" }), env)).status).toBe(403);
    const second = (await j(await api.request(`/events/${event}/links`, owner("POST", {}), env))).body.token;
    expect((await j(await shareRoutes.request("/", guest(second), env))).body.event.canEdit).toBe(false);
    await api.request(`/events/${event}/lock`, owner("DELETE"), env);
    expect((await j(await shareRoutes.request("/", guest(token), env))).body.event.canEdit).toBe(true);
    expect((await j(await api.request(`/events/${event}/links`, owner("DELETE"), env))).body.revoked).toBe(2);
    expect((await shareRoutes.request("/", guest(token), env)).status).toBe(404);
  });

  it("guest writes are capped per event per hour", async () => {
    const t = (await j(await api.request(`/events/${event}/links`, owner("POST", {}), env))).body.token;
    await h.db.root.query(
      "insert into group_log (owner_id, event_id, action, data) select m.owner_id, m.event_id, 'x', '{}' from (select owner_id, event_id from group_members where event_id = $1 limit 1) m cross join generate_series(1, $2)",
      [event, GUEST_WRITES_PER_HOUR],
    );
    expect((await shareRoutes.request("/members", guest(t, "POST", { name: "Zed" }), env)).status).toBe(429);
    expect((await shareRoutes.request("/", guest(t), env)).status).toBe(200);
  });

  it("the owner adds a bank row as a cost: the bank's amount, and only their part counts", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await neonStore(h.db).import([{ importId: "api-1", date: day, name: "Lake Shop", amount: -45, currency: "EUR", amountHome: -45, fee: 0, bankType: "", account: "Everyday", kind: "Spend", category: "Groceries", share: 1, needsReview: false } as any]);
    const [{ id: fact }] = await h.db.query("select id::text from facts where external_id = 'api-1'");
    const r = await j(await api.request(`/events/${event}/costs`, owner("POST", { factId: fact, split: { by: "weights", weights: { [me]: 1, [p3]: 8 } } }), env));
    expect(r.status).toBe(200);
    const g = (await j(await api.request(`/events/${event}/group`, owner(), env))).body.group;
    expect(g.costs.find((c: any) => c.id === r.body.id)).toMatchObject({ title: "Lake Shop", cents: 4500, paidBy: me, factId: fact, waiting: false });
    const row = (await neonStore(h.db).rows.list({ from: "0001-01-01", to: "9999-12-31" })).find((t: any) => t.id === fact)!;
    // 5 of this row plus 30 of Bea's groceries (the guest's Fuel claim has no real bank row, so it doesn't count).
    expect(myAmount(row)).toBe(-35);
    // A friend's new cost you share moves your part on that row right away (no import needed).
    await h.db.root.query("delete from group_log where action = 'x'");
    const t = (await j(await api.request(`/events/${event}/links`, owner("POST", {}), env))).body.token;
    expect((await shareRoutes.request("/costs", guest(t, "POST", { title: "Boat", cents: 1000, paidBy: p3, split: { by: "weights", weights: { [me]: 1, [p3]: 1 } } }), env)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1500));
    // Read with a fresh connection: this test's own one keeps the core it loaded before.
    const after = (await neonStore(h.db.as(OWNER_ID)).rows.list({ from: "0001-01-01", to: "9999-12-31" })).find((t: any) => t.id === fact)!;
    expect(myAmount(after)).toBe(-40);
    // The same row can't be a second cost; money in can't be a cost.
    expect((await api.request(`/events/${event}/costs`, owner("POST", { factId: fact, split: { by: "weights", weights: { [me]: 1 } } }), env)).status).toBe(400);
  });

  it("a guest who says they are the owner still can't move the owner's bank row", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await neonStore(h.db).import([{ importId: "api-2", date: day, name: "Ferry Line", amount: -777, currency: "EUR", amountHome: -777, fee: 0, bankType: "", account: "Everyday", kind: "Spend", category: "Travel", share: 1, needsReview: false } as any]);
    const [{ id: fact }] = await h.db.query("select id::text from facts where external_id = 'api-2'");
    const t = (await j(await api.request(`/events/${event}/links`, owner("POST", {}), env))).body.token;
    const asOwner = { "x-member": me };
    const ferry = { title: "Ferry", cents: 77700, paidBy: me, split: { by: "weights", weights: { [p3]: 1 } }, date: day };
    expect((await shareRoutes.request("/costs", guest(t, "POST", ferry, asOwner), env)).status).toBe(200);
    expect((await shareRoutes.request("/payments", guest(t, "POST", { from: me, to: p3, cents: 77700 }, asOwner), env)).status).toBe(200);
    // Nor by changing a cost the owner wrote down (as the guest's own database role, which may only touch some columns).
    const mine = (await j(await api.request(`/events/${event}/costs`, owner("POST", { ...ferry, title: "Tram", cents: 100 }), env))).body.id;
    expect((await shareRoutes.request(`/costs/${mine}`, guest(t, "PATCH", { cents: 77700 }, asOwner), env)).status).toBe(200);
    await neonStore(h.db.as(OWNER_ID)).step("groups");
    const row = (await neonStore(h.db.as(OWNER_ID)).rows.list({ from: "0001-01-01", to: "9999-12-31" })).find((r: any) => r.id === fact)!;
    expect(row).toMatchObject({ kind: "Spend", share: 1 });
    const g = (await j(await api.request(`/events/${event}/group`, owner(), env))).body.group;
    expect([...g.costs, ...g.payments].filter((x: any) => x.cents === 77700).map((x: any) => [x.waiting, x.addedBy])).toEqual([[true, null], [true, null], [true, null]]);
  });
});
