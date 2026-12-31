import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER, testApp, type TestApp } from "./helpers/app";
import { line as row } from "./helpers/rows";

let app: TestApp;
const authed = { headers: { Authorization: "Bearer t" } };
const as = (who: string) => ({ headers: { cookie: `session=${who}` } });
const rule = (merchant: string, category = "Restaurants") => ({ method: "POST", body: JSON.stringify({ merchant, kind: "Spend", category, share: null }) });
/** A request as `who` (an auth object above), with an optional body. */
const req = (who: { headers: Record<string, string> }, init: RequestInit = {}) => ({ ...init, headers: { ...who.headers, "content-type": "application/json" } });
beforeEach(() => void vi.stubGlobal("fetch", async () => Response.json(null)));
afterEach(() => vi.unstubAllGlobals());

describe("api routes (demo account)", () => {
  const month = new Date().toISOString().slice(0, 7);
  const gets = ["/auth-config", "/me", "/bank", "/ledger", "/balances", "/sources", "/accounts", "/rules", "/inbox", "/subscriptions", "/net-worth", `/reports/${month}`, `/reports/${month}/csv`, "/people", "/places", "/trips", "/receipts/status"];
  beforeAll(async () => {
    app = await testApp({ empty: true });
  });

  it.each(gets)("GET %s is 200", async (path) => {
    const res = await app.request(`/api${path}?demo=1`);
    expect(res.status).toBe(200);
  });

  it("a receipt that waits for its payment can be read by its id, and only by whose it is", async () => {
    const saved: any = await (await app.request("/api/receipts", { ...req(as("rita")), method: "POST", body: JSON.stringify({ date: "2026-11-30", store: "Corner Shop", total: 5, currency: "SEK", items: [{ item: "Milk", price: 2 }, { item: "Bread", price: 3 }] }) })).json();
    const read = (who: { headers: Record<string, string> }, id = saved.receiptId) => app.request(`/api/receipts/${id}`, who);
    const mine = await read(as("rita"));
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ store: "Corner Shop", total: 5, currency: "SEK", items: [{ item: "Milk", price: 2 }, { item: "Bread", price: 3 }], files: [] });
    expect((await read(as("someone"))).status).toBe(404);
    await app.request(`/api/receipts/${saved.receiptId}`, { ...req(as("rita")), method: "DELETE" });
    expect((await read(as("rita"))).status).toBe(404);
  });

  it("a receipt for a payment that isn't there, or on a day that doesn't exist, is a 400", async () => {
    const save = (body: object) => app.request("/api/receipts", { ...req(authed), method: "POST", body: JSON.stringify({ date: "2026-11-30", items: [{ item: "Milk", price: 2 }], ...body }) });
    expect((await save({ ledgerRow: crypto.randomUUID() })).status).toBe(400);
    expect((await save({ date: "2026-02-30" })).status).toBe(400);
  });

  it("a month's report also comes as CSV", async () => {
    const csv = await app.request(`/api/reports/${month}/csv?demo=1`, {});
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
  });

  it("the demo user has made-up rows, the owner's data stays empty, and demo edits never reach it", async () => {
    const demoRows = await (await app.request("/api/ledger?demo=1")).json() as any;
    expect(JSON.stringify(demoRows).length).toBeGreaterThan(1000);
    expect((await app.request("/api/rules?demo=1", { ...rule("kiosk"), headers: { "content-type": "application/json" } })).status).toBe(200);
    expect(await app.db("ledger", OWNER).query("select (select count(*) from facts) as t, (select count(*) from judgments where subject_type = 'merchant') as r")).toEqual([{ t: 0, r: 0 }]);
  });

  it("real routes need a sign-in; the token and the owner's account are the same user", async () => {
    expect((await app.request("/api/rules")).status).toBe(401);
    expect((await app.request("/api/rules", req(authed, rule("cafe")))).status).toBe(200);
    const viaAccount = await (await app.request("/api/rules", as("owner"))).json() as any;
    expect(viaAccount.rules.map((r: any) => r.merchant)).toEqual(["cafe"]);
    expect(await (await app.request("/api/me", as("owner"))).json() as any).toMatchObject({ by: "account", email: "owner@x.test", owner: true });
  });

  it("an account nobody has seen before gets its own empty data, and the same merchant can have a rule in both", async () => {
    expect((await (await app.request("/api/rules", as("bea"))).json() as any).rules).toEqual([]);
    expect((await (await app.request("/api/ledger", as("bea"))).json() as any).rows ?? []).toEqual([]);
    expect((await app.request("/api/rules", req(as("bea"), rule("cafe", "Groceries")))).status).toBe(200);
    const owner = await (await app.request("/api/rules", authed)).json() as any;
    const bea = await (await app.request("/api/rules", as("bea"))).json() as any;
    expect(owner.rules.map((r: any) => [r.merchant, r.category])).toEqual([["cafe", "Restaurants"]]);
    expect(bea.rules.map((r: any) => [r.merchant, r.category])).toEqual([["cafe", "Groceries"]]);
  });
});

describe("a receipt photo read twice", () => {
  it("comes back with the one already saved", async () => {
    app = await testApp({ empty: true });
    const read = async () => (await app.request("/api/receipts/read?demo=1", { method: "POST", headers: { "content-type": "image/jpeg" }, body: new Uint8Array([1]) })).json() as any;
    const first = await read();
    expect(first.saved).toEqual([]);
    const { store, date, total, items } = first.receipt;
    const made = await (await app.request("/api/receipts?demo=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ store, date, total, items }) })).json() as any;
    expect((await read()).saved).toEqual([{ receiptId: made.receiptId, date, store, ledgerRow: null }]);
  });
});

describe("a receipt linked in the Inbox", () => {
  it("files its payment in the same call", async () => {
    app = await testApp({ empty: true, settings: { AI_API_KEY: "k", AI_MODEL: "m" } });
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      if (!String(url).includes("/chat/completions")) return Response.json(null);
      const { payments } = JSON.parse(JSON.parse(init.body).messages[1].content);
      const answers = payments.map((p: any) => ({ id: p.id, kind: "Spend", category: /burger/.test(p.receipt ?? "") ? "Restaurants" : null, confidence: 0.97, reason: "-" }));
      return Response.json({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ answers }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    const store = app.store();
    const day = new Date().toISOString().slice(0, 10);
    await store.import([row("cafe", day, -4, { name: "Cafe Corner", category: "Restaurants" }), row("host", day, -11.95, { name: "TRAVEL HOST OY", category: null, needsReview: true })]);
    const saved = await store.receipts.save({ date: day, items: [{ item: "Double beef burger", price: 11.95 }], store: "Burger Place", total: 11.95, docKind: "receipt" });
    const host = (await store.rows.list({ from: day, to: day })).find((r) => r.name === "TRAVEL HOST OY")!;
    const res = await app.request(`/api/inbox/documents/${saved.receiptId}/link`, { ...req(authed), method: "POST", body: JSON.stringify({ rowId: host.id }) });
    expect(await res.json()).toMatchObject({ row: { category: "Restaurants", needsReview: false, receiptItems: 1 } });
  });
});

describe("a shop filed the same way twice", () => {
  it("brings a rule to ask about; a no is kept, and can be undone", async () => {
    app = await testApp({ empty: true });
    vi.stubGlobal("fetch", async () => Response.json(null));
    const store = app.store();
    const day = new Date().toISOString().slice(0, 10);
    await store.import(["1", "2"].map((n) => row(`k${n}`, day, -4, { name: `CORNER KIOSK ${n}`, category: null, needsReview: true })));
    const [a, b] = await store.rows.list({ from: day, to: day });
    const send = async (method: string, path: string, body: object = {}) => (await app.request(`/api${path}`, { ...req(authed), method, body: JSON.stringify(body) })).json() as any;
    const file = (id: string) => send("PATCH", `/transactions/${id}`, { kind: "Spend", category: "Groceries", needsReview: false });
    expect((await file(a!.id)).offer).toBeNull();
    expect((await file(b!.id)).offer).toMatchObject({ merchant: "corner kiosk", category: "Groceries", times: 2 });
    expect((await send("POST", "/rules/decline")).error).toBeTruthy();
    const { batch } = await send("POST", "/rules/decline", { merchant: "corner kiosk" });
    expect((await file(b!.id)).offer).toBeNull();
    await send("POST", `/decisions/${batch}/undo`);
    expect((await file(b!.id)).offer).toMatchObject({ merchant: "corner kiosk" });
  });
});
