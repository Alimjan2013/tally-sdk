import { beforeAll, describe, expect, it } from "vitest";
import { OWNER, testApp, type TestApp } from "./helpers/app";
import { GUEST_WRITES_PER_HOUR } from "../src/server/routes/share";
import { hashToken } from "../src/core/tokens";
import { myAmount } from "../src/core/report";

let app: TestApp;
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
    app = await testApp({ settings: { SHARE_ORIGINS: "https://split.test" } });
    event = (await j(await app.request("/api/trips", owner("POST", { name: "Cabin", start: "2026-12-20", end: "2026-12-22", notes: "Lake house" })))).body.trip.id;
  });

  it("the owner shares an event and gets a link once", async () => {
    expect((await j(await app.request(`/api/events/${event}/group`, owner()))).body).toEqual({ group: null, links: [], scansThisWeek: 0 });
    const started = await j(await app.request(`/api/events/${event}/group`, owner("POST", { ownerName: "Me", count: 3 })));
    expect(started.body.group.members.map((m: any) => m.name)).toEqual(["Me", "Person 2", "Person 3"]);
    [me, p2, p3] = started.body.group.members.map((m: any) => m.id);
    token = (await j(await app.request(`/api/events/${event}/links`, owner("POST", { days: 30 })))).body.token;
    expect(token.length).toBeGreaterThan(40);
    expect((await j(await app.request(`/api/events/${event}/group`, owner()))).body.links).toHaveLength(1);
  });

  it("another event id, or a bad body, is refused", async () => {
    expect((await app.request(`/api/events/${crypto.randomUUID()}/group`, owner())).status).toBe(400);
    expect((await app.request(`/api/events/${event}/group`, owner("POST", { ownerName: "", count: 3 }))).status).toBe(400);
    expect((await app.request(`/api/events/nope/group`, owner())).status).toBe(400);
  });

  it("a guest opens the page with the token, sees no bank ids, and CORS only answers the share host", async () => {
    const r = await app.request("/share", guest(token));
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("https://split.test");
    const page = (await r.json()) as any;
    expect(page.event).toMatchObject({ name: "Cabin", notes: "Lake house", currency: "EUR", canEdit: true });
    expect(page.members[0]).not.toHaveProperty("personId");
    const other = await app.request("/share", guest(token, "GET", undefined, { origin: "https://evil.test" }));
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    expect((await app.request("/share", { method: "OPTIONS", headers: { origin: "https://split.test" } })).status).toBe(204);
    expect((await app.request("/share", guest("x".repeat(43)))).status).toBe(404);
  });

  it("guests add people and costs; balances move; the owner's name and bank rows are not theirs", async () => {
    let page = (await j(await app.request(`/share/members/${p2}`, guest(token, "PATCH", { name: "Bea" }, { "x-member": p2 })))).body;
    expect(page.members.map((m: any) => m.name)).toEqual(["Me", "Bea", "Person 3"]);
    page = (await j(await app.request("/share/costs", guest(token, "POST", { title: "Groceries", cents: 9000, paidBy: p2, split: { by: "weights", weights: { [me]: 1, [p2]: 1, [p3]: 1 } } }, { "x-member": p2 })))).body;
    expect(page.balances.map((b: any) => b.net)).toEqual([-3000, 6000, -3000]);
    expect(page.log[0]).toMatchObject({ memberId: p2, action: "cost.add" });
    expect((await app.request(`/share/members/${me}`, guest(token, "PATCH", { name: "Boss" }))).status).toBe(400);
    // A cost the owner paid, added by a guest, waits for the owner's bank row.
    page = (await j(await app.request("/share/costs", guest(token, "POST", { title: "Fuel", cents: 3000, paidBy: me, split: { by: "weights", weights: { [me]: 1, [p3]: 1 } } })))).body;
    expect(page.costs.find((c: any) => c.title === "Fuel")).toMatchObject({ waiting: true, bank: false });
    // A cost that is the owner's bank row can't be changed by a guest.
    const fuel = page.costs.find((c: any) => c.title === "Fuel").id;
    await app.db("event", event).query("update costs set fact_id = ? where id = ?", [crypto.randomUUID(), fuel]);
    expect((await j(await app.request(`/share/costs/${fuel}`, guest(token, "DELETE")))).body.error).toMatch(/owner's bank/);
    expect((await app.request("/share/costs", guest(token, "POST", { title: "x", cents: 0, paidBy: me, split: { by: "weights", weights: {} } }))).status).toBe(400);
  });

  it("the owner manages people: someone who took part can only leave", async () => {
    const bea = await j(await app.request(`/api/events/${event}/members/${p2}`, owner("DELETE")));
    expect(bea.body.error).toMatch(/left/);
    expect((await app.request(`/api/events/${event}/members/${p2}`, owner("PATCH", { left: true }))).status).toBe(200);
    const added = (await j(await app.request(`/api/events/${event}/members`, owner("POST", { name: "Mika" })))).body.id;
    expect((await app.request(`/api/events/${event}/members/${added}`, owner("DELETE"))).status).toBe(200);
  });

  it("a locked page reads but can't be changed; a new link of a locked event is locked too; revoked links stop", async () => {
    expect((await j(await app.request(`/api/events/${event}/lock`, owner("POST")))).body.locked).toBe(1);
    expect((await j(await app.request("/share", guest(token)))).body.event.canEdit).toBe(false);
    expect((await app.request("/share/members", guest(token, "POST", { name: "Zed" }))).status).toBe(403);
    const second = (await j(await app.request(`/api/events/${event}/links`, owner("POST", {})))).body.token;
    expect((await j(await app.request("/share", guest(second)))).body.event.canEdit).toBe(false);
    await app.request(`/api/events/${event}/lock`, owner("DELETE"));
    expect((await j(await app.request("/share", guest(token)))).body.event.canEdit).toBe(true);
    expect((await j(await app.request(`/api/events/${event}/links`, owner("DELETE")))).body.revoked).toBe(2);
    expect((await app.request("/share", guest(token))).status).toBe(404);
  });

  it("guest writes are capped per event per hour", async () => {
    const t = (await j(await app.request(`/api/events/${event}/links`, owner("POST", {})))).body.token;
    await app.db("event", event).query("with recursive n (i) as (select 1 union all select i + 1 from n where i < ?) insert into log (action, data, at) select 'x', '{}', ? from n", [GUEST_WRITES_PER_HOUR, new Date().toISOString()]);
    expect((await app.request("/share/members", guest(t, "POST", { name: "Zed" }))).status).toBe(429);
    expect((await app.request("/share", guest(t))).status).toBe(200);
  });

  it("the owner adds a bank row as a cost: the bank's amount, and only their part counts", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await app.store().import([{ importId: "api-1", date: day, name: "Lake Shop", amount: -45, currency: "EUR", amountHome: -45, fee: 0, bankType: "", account: "Everyday", kind: "Spend", category: "Groceries", share: 1, needsReview: false } as any]);
    const [{ id: fact }] = await app.db("ledger", OWNER).query("select id from facts where external_id = 'api-1'");
    const r = await j(await app.request(`/api/events/${event}/costs`, owner("POST", { factId: fact, split: { by: "weights", weights: { [me]: 1, [p3]: 8 } } })));
    expect(r.status).toBe(200);
    const g = (await j(await app.request(`/api/events/${event}/group`, owner()))).body.group;
    expect(g.costs.find((c: any) => c.id === r.body.id)).toMatchObject({ title: "Lake Shop", cents: 4500, paidBy: me, factId: fact, waiting: false });
    const row = (await app.store().rows.list({ from: "0001-01-01", to: "9999-12-31" })).find((t: any) => t.id === fact)!;
    // 5 of this row plus 30 of Bea's groceries (the guest's Fuel claim has no real bank row, so it doesn't count).
    expect(myAmount(row)).toBe(-35);
    // A friend's new cost you share moves your part on that row right away (no import needed).
    await app.db("event", event).query("delete from log where action = 'x'");
    const t = (await j(await app.request(`/api/events/${event}/links`, owner("POST", {})))).body.token;
    expect((await app.request("/share/costs", guest(t, "POST", { title: "Boat", cents: 1000, paidBy: p3, split: { by: "weights", weights: { [me]: 1, [p3]: 1 } } }))).status).toBe(200);
    await app.settled();
    const after = (await app.store().rows.list({ from: "0001-01-01", to: "9999-12-31" })).find((t: any) => t.id === fact)!;
    expect(myAmount(after)).toBe(-40);
    // The same row can't be a second cost.
    expect((await app.request(`/api/events/${event}/costs`, owner("POST", { factId: fact, split: { by: "weights", weights: { [me]: 1 } } }))).status).toBe(400);
  });

  it("a guest who says they are the owner still can't move the owner's bank row", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await app.store().import([{ importId: "api-2", date: day, name: "Ferry Line", amount: -777, currency: "EUR", amountHome: -777, fee: 0, bankType: "", account: "Everyday", kind: "Spend", category: "Travel", share: 1, needsReview: false } as any]);
    const [{ id: fact }] = await app.db("ledger", OWNER).query("select id from facts where external_id = 'api-2'");
    const t = (await j(await app.request(`/api/events/${event}/links`, owner("POST", {})))).body.token;
    const asOwner = { "x-member": me };
    const ferry = { title: "Ferry", cents: 77700, paidBy: me, split: { by: "weights", weights: { [p3]: 1 } }, date: day };
    expect((await app.request("/share/costs", guest(t, "POST", ferry, asOwner))).status).toBe(200);
    expect((await app.request("/share/payments", guest(t, "POST", { from: me, to: p3, cents: 77700 }, asOwner))).status).toBe(200);
    // Nor by changing a cost the owner wrote down (as the guest's own database role, which may only touch some columns).
    const mine = (await j(await app.request(`/api/events/${event}/costs`, owner("POST", { ...ferry, title: "Tram", cents: 100 })))).body.id;
    expect((await app.request(`/share/costs/${mine}`, guest(t, "PATCH", { cents: 77700 }, asOwner))).status).toBe(200);
    await app.store().step("groups");
    const row = (await app.store().rows.list({ from: "0001-01-01", to: "9999-12-31" })).find((r: any) => r.id === fact)!;
    expect(row).toMatchObject({ kind: "Spend", share: 1 });
    const g = (await j(await app.request(`/api/events/${event}/group`, owner()))).body.group;
    expect([...g.costs, ...g.payments].filter((x: any) => x.cents === 77700).map((x: any) => [x.waiting, x.addedBy])).toEqual([[true, null], [true, null], [true, null]]);
  });

  it("a link from before 1.0, which has no id in it, opens the event the app says it is for", async () => {
    const old = "o".repeat(43);
    await app.db("event", event).query("insert into links (token_hash, can_edit, scans_per_week, created_at) values (?, 1, 10, '2026-01-01T00:00:00.000Z')", [await hashToken(old)]);
    expect((await app.request("/share", guest(old))).status).toBe(404);
    const asked: string[] = [];
    const knows = await testApp({ databases: app.dbs, eventOfLink: async (token) => (asked.push(token), token === old ? event : null) });
    expect((await knows.request("/share", guest(old))).status).toBe(200);
    expect((await knows.request("/share", guest("n".repeat(43)))).status).toBe(404);
    const now = (await j(await app.request(`/api/events/${event}/links`, owner("POST", {})))).body.token;
    expect((await knows.request("/share", guest(now))).status).toBe(200);
    expect(asked).toEqual([old, "n".repeat(43)]);
  });
});
