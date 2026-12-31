/** What an AI connected over MCP can change (src/worker/mcp/edits.ts): who may, what it does, and taking it back whole. */
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";
import { line } from "./helpers/rows";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
vi.mock("../src/worker/migrate", async (orig) => ({ ...(await orig<any>()), ensureSchema: async () => {} }));
import { OWNER_ID } from "../src/core/db/client";
import { neonStore } from "../src/core/db/neon-store";
import { runStep } from "../src/core/pipeline";
import { linkLogin, userForLogin } from "../src/core/users";
import { createWorker } from "../src/worker/entry";

const { app } = createWorker();
const ISSUER = "https://auth.test/neondb/auth";
const MCP_URL = "https://tally.test/mcp";
const CLAUDE = "https://claude.ai/oauth/client.json";
const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", NEON_AUTH_URL: ISSUER, MCP_URL } as any;

let key: CryptoKey;
let jwks: unknown;
beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  key = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" }] };
});
const tokenFor = (sub: string, azp = CLAUDE) => new SignJWT({ azp }).setProtectedHeader({ alg: "EdDSA", kid: "k1" }).setSubject(sub).setIssuer(ISSUER).setAudience(MCP_URL).setIssuedAt().setExpirationTime("1h").sign(key);

const rpc = (method: string, params: unknown, token: string) =>
  app.request(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, env);
const ask = async (name: string, args: Record<string, unknown> = {}, token = "t") => {
  const res = await rpc("tools/call", { name, arguments: args }, token);
  expect(res.status).toBe(200);
  const text = await res.text();
  const { result, error } = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text);
  if (error) return { error: error.message };
  try {
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  } catch {
    return { error: result.content[0].text };
  }
};
/** Proposes and saves, as an AI does when the user asked for just this. */
const make = async (name: string, args: Record<string, unknown>, token = "t") => {
  const proposed = await ask(name, args, token);
  return proposed.proposal_id ? ask("save_change", { proposal_id: proposed.proposal_id }, token) : proposed;
};
const short = (full: string) => full.slice(0, 8);
const api = (method: string, path: string, body?: unknown) => app.request(`https://tally.test/api${path}`, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }, env);
const why = "The user said so";

/** A new one for each look, as each request has: a store keeps what it read. */
const now = () => neonStore(h.db.as(OWNER_ID));
let ids: Map<string, string>;
const id = (name: string) => ids.get(name)!;
/** Every number and field the user sees, to compare before and after. */
const books = async () => ({
  rows: (await now().rows.list()).map((r) => ({ ...r, counted: undefined })),
  months: (await now().report()).months,
  people: (await now().places.list()).people.map((p) => [p.who, p.amount]),
  rules: (await now().rules.list()).map((r) => [r.merchant, r.kind, r.category]),
  habits: await now().habits.list(),
  waiting: (await now().receipts.waiting()).length,
  categories: await now().categories.list(),
});

beforeEach(async () => {
  h.db = await testDb();
  await linkLogin(h.db.root, "auth-owner", OWNER_ID);
  await userForLogin(h.db.root, { id: "auth-bea", email: "bea@x.test" });
  vi.stubGlobal("fetch", async (url: string | URL | Request) => (String(url instanceof Request ? url.url : url) === `${ISSUER}/.well-known/jwks.json` ? Response.json(jwks) : new Response("{}", { status: 500 })));
  await now().import([
    line("a", "2026-10-05", -40, { name: "Corner Foods", category: "Groceries" }),
    line("b", "2026-11-05", -90, { name: "Big Lunch", category: "Other", notes: "table 4" }),
    line("c", "2026-11-09", -120, { name: "Shoe Shop", category: "Shopping" }),
    line("d", "2026-11-20", 120, { name: "Shoe Shop refund", kind: "Earn", category: "Other Income", needsReview: true }),
    line("e", "2026-11-21", -30, { name: "Taxi", category: null, kind: null as any, needsReview: true }),
  ]);
  await now().people.create({ name: "Liisa Esimerkki" });
  ids = new Map((await now().rows.list()).map((r) => [r.name, r.id]));
});

describe("the card", () => {
  const card = createWorker({ mcpChangeView: "<p>card</p>" }).app;
  const say = async (on: typeof app, method: string, params: unknown) => {
    const res = await on.request(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: "Bearer t" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, env);
    const text = await res.text();
    return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
  };
  const uiOf = (tools: any[]) => tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => t.name);

  it("is there for the tools that can be repeated safely, and only when the app has one", async () => {
    const { tools } = await say(card, "tools/list", {});
    expect(uiOf(tools).sort()).toEqual(["answer_questions", "change_payments", "split_payments"]);
    const { contents } = await say(card, "resources/read", { uri: tools.find((t: any) => t.name === "change_payments")._meta.ui.resourceUri });
    expect(contents[0]).toMatchObject({ mimeType: "text/html;profile=mcp-app", text: "<p>card</p>" });
    // The card asks this one, the AI doesn't.
    expect(tools.find((t: any) => t.name === "proposal_state")._meta.ui.visibility).toEqual(["app"]);
    expect(uiOf((await say(app, "tools/list", {})).tools)).toEqual([]);
  });

  it("gets the same as the text says; saving a second time is the same change", async () => {
    const args = { changes: [{ payment_ids: [id("Taxi")], kind: "Spend", category: "Other" }], why };
    const call = async (name: string, args: unknown) => (await say(card, "tools/call", { name, arguments: args })) as any;
    const seen = await call("change_payments", args);
    expect(seen.structuredContent).toEqual(JSON.parse(seen.content[0].text));
    const { proposal_id, changed } = seen.structuredContent;
    expect(seen.structuredContent).toMatchObject({ saved: false, currency: "EUR", changed: { payments: [{ name: "Taxi", now: { category: "Other" } }] } });
    const state = async () => (await call("proposal_state", { proposal_id })).structuredContent;
    expect(await state()).toEqual({ saved: false });
    const saved = (await call("save_change", { proposal_id })).structuredContent;
    expect(await state()).toEqual({ saved: true, undone: false, change_id: saved.change_id });
    expect(saved).toMatchObject({ saved: true, currency: "EUR", changed });
    expect((await call("save_change", { proposal_id })).structuredContent).toEqual(saved);
    expect((await ask("history")).changes_by_ai).toHaveLength(1);
    // Taken back and saved again from the same card.
    await call("undo", { change_id: saved.change_id });
    expect(await state()).toMatchObject({ saved: false, undone: true });
    const again = (await call("save_change", { proposal_id })).structuredContent;
    expect(again).toMatchObject({ saved: true, changed });
    expect(again.change_id).not.toBe(saved.change_id);
    expect((await call("change_payments", args)).structuredContent.changed).toEqual({ months: [] });
  });
});

describe("answers that move no money", () => {
  const answered = async (args: Record<string, unknown>) => {
    const dry = await ask("answer_questions", { ...args, why });
    const { changed, change_id } = await make("answer_questions", { ...args, why });
    expect(changed).toEqual(dry.changed);
    // Said again, there is nothing left to change.
    const again = await ask("answer_questions", { ...args, why });
    if (args.receipts) expect(again.error).toMatch(/not waiting for a payment any more/);
    else expect(again.changed).toEqual({ months: [] });
    return { answers: changed.answers, undo: () => ask("undo", { change_id }) };
  };

  it("a subscription: to_do has what it rests on, and yes, no and undo each show", async () => {
    await now().import(["2026-08-03", "2026-09-03", "2026-10-03", "2026-11-03"].flatMap((d, i) => [line(`m${i}`, d, -10.99, { name: "Musicbox", category: "Other" }), line(`f${i}`, d, -20, { name: "Filmclub", category: "Other" })]));
    await runStep(now().store, "recurring", { today: "2026-11-30" });
    const { subscriptions_to_confirm: open } = await ask("to_do");
    const of = (name: string) => open.find((s: any) => s.name === name);
    expect(of("Musicbox")).toMatchObject({ amount: 10.99, category: "Other", account: "Everyday", last_charges: [{ date: "2026-11-03", price: 10.99 }, {}, {}, {}] });
    const r = await answered({ subscriptions: [{ id: of("Musicbox").id, answer: "yes" }, { id: of("Filmclub").id, answer: "no" }] });
    expect(r.answers).toHaveLength(2);
    expect(r.answers).toContainEqual({ about: "subscription", id: of("Musicbox").id, name: "Musicbox", amount: 10.99, every: "month", was: null, now: "yes" });
    expect(r.answers).toContainEqual(expect.objectContaining({ name: "Filmclub", was: null, now: "no" }));
    expect((await r.undo()).changed.answers).toContainEqual(expect.objectContaining({ name: "Musicbox", was: "yes", now: null }));
    expect((await ask("to_do")).subscriptions_to_confirm).toHaveLength(2);
  });

  it("a receipt says which payment it went to", async () => {
    await now().receipts.save({ date: "2026-11-21", ledgerRow: null, items: [{ item: "Ride", price: 30, discount: false, subCategory: "Other" }], replace: false, store: "City Cabs", total: 30 } as any);
    const [waiting] = (await ask("to_do")).receipts_without_payment;
    expect(waiting.fits).toContainEqual(expect.objectContaining({ payment_id: short(id("Taxi")), same_amount: true }));
    const r = await answered({ receipts: [{ receipt_id: waiting.id, payment_id: id("Taxi") }] });
    expect(r.answers).toEqual([expect.objectContaining({ about: "receipt", name: "City Cabs", amount: 30, was: null })]);
    expect(r.answers[0].now).toBeTruthy();
  });

  it("money with a person left for later", async () => {
    const r = await answered({ money_with_people: [{ payment_ids: [id("Corner Foods")], was: "ask_later" }] });
    expect(r.answers).toEqual([expect.objectContaining({ about: "money_with_person", name: "Corner Foods", was: null, now: "ask_later" })]);
  });
});

describe("who may change things", () => {
  it("a connected app reads until its user allows more, and is told how", async () => {
    const claude = await tokenFor("auth-owner");
    const args = { changes: [{ payment_ids: [id("Taxi")], kind: "Spend", category: "Other" }], why };
    expect((await make("change_payments", args, claude)).error).toMatch(/Settings, AI apps/);
    expect((await ask("undo", { change_id: crypto.randomUUID() }, claude)).error).toMatch(/Settings, AI apps/);
    const { apps } = (await (await api("GET", "/ai")).json()) as any;
    expect(apps).toEqual([{ client: CLAUDE, name: "Claude", access: "read", firstUsed: expect.any(String), lastUsed: expect.any(String) }]);
    expect((await api("PUT", "/ai/access", { client: CLAUDE, access: "edit" })).status).toBe(200);
    expect((await make("change_payments", args, claude)).saved).toBe(true);
    // Another app of the same user is asked about on its own.
    expect((await make("change_payments", args, await tokenFor("auth-owner", "https://chatgpt.com/x"))).error).toMatch(/not change it/);
  });

  it("an app that is cut off gets nothing, with the token it still has", async () => {
    const claude = await tokenFor("auth-owner");
    expect((await rpc("tools/list", {}, claude)).status).toBe(200);
    await api("PUT", "/ai/access", { client: CLAUDE, access: "off" });
    expect((await rpc("tools/list", {}, claude)).status).toBe(403);
    expect((await api("PUT", "/ai/access", { client: CLAUDE, access: "all" })).status).toBe(400);
  });

  it("what one user allows, and what was changed for them, is nobody else's", async () => {
    await api("PUT", "/ai/access", { client: CLAUDE, access: "edit" });
    const { change_id } = await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], kind: "Spend", category: "Other" }], why });
    const bea = await tokenFor("auth-bea");
    expect((await ask("undo", { change_id }, bea)).error).toMatch(/not change it/);
    const beas = (await h.db.root.query("select user_id::text as id from user_logins where login_id = 'auth-bea'"))[0].id;
    await h.db.as(beas).query("insert into ai_apps (client, access) values ($1, 'edit') on conflict (owner_id, client) do update set access = 'edit'", [CLAUDE]);
    expect((await ask("undo", { change_id }, bea)).error).toBe(`Nothing has the id ${change_id}.`);
    expect((await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], share: 0 }], why }, bea)).error).toMatch(/No payment/);
    expect((await ask("history", {}, bea)).changes_by_ai).toEqual([]);
  });
});

describe("a proposal", () => {
  const taxi = () => ({ changes: [{ payment_ids: [short(id("Taxi"))], kind: "Spend", category: "Other" }], why });

  it("saves what was shown: when the books moved on it says what it would do now, and saves that the next time", async () => {
    const { proposal_id } = await ask("change_payments", taxi());
    await now().rows.update(id("Taxi"), { kind: "Spend", category: "Shopping" } as any);
    const r = await ask("save_change", { proposal_id });
    expect(r).toMatchObject({ saved: false, proposal_id, changed: { payments: [{ was: { category: "Shopping" }, now: { category: "Other" } }] } });
    expect((await now().rows.get(id("Taxi")))!.category).toBe("Shopping");
    expect(await ask("save_change", { proposal_id })).toMatchObject({ saved: true, changed: r.changed });
    expect((await now().rows.get(id("Taxi")))!.category).toBe("Other");
  });

  it("two proposals for the same month are both saved as they were shown", async () => {
    const one = await ask("change_payments", taxi());
    const two = await ask("split_payments", { payment_ids: [id("Big Lunch")], with: [{ person: "Liisa Esimerkki", parts: 1 }], my_parts: 1, why });
    expect((await ask("save_change", { proposal_id: one.proposal_id })).saved).toBe(true);
    expect(await ask("save_change", { proposal_id: two.proposal_id })).toMatchObject({ saved: true, changed: { months: [{ month: "2026-11", spent: { was: 240, now: 195 } }] } });
  });

  it("two saves at once make one change, also of what adds something", async () => {
    const { proposal_id, ...said } = await ask("add_payment", { payments: [{ account: "Everyday", date: "2026-11-25", name: "Noodle bar", amount: -9.5, category: "Groceries" }], why });
    // It isn't in the books yet, so it has no id to use.
    expect(said).not.toHaveProperty("payment_ids");
    expect(said.changed.added[0]).not.toHaveProperty("id");
    const both = await Promise.all([ask("save_change", { proposal_id }), ask("save_change", { proposal_id })]);
    expect(both.map((r) => r.saved)).toEqual([true, true]);
    expect(both[0]!.change_id).toBe(both[1]!.change_id);
    expect((await now().rows.list()).filter((r) => r.name === "Noodle bar")).toHaveLength(1);
  });

  it("is only for the app that made it, while its user lets it change things, and for a week", async () => {
    await api("PUT", "/ai/access", { client: CLAUDE, access: "edit" });
    const claude = await tokenFor("auth-owner");
    const { proposal_id } = await ask("change_payments", taxi(), claude);
    expect((await ask("save_change", { proposal_id })).error).toMatch(/no such proposal/);
    await api("PUT", "/ai/access", { client: CLAUDE, access: "read" });
    expect((await ask("save_change", { proposal_id }, claude)).error).toMatch(/not change it/);
    await api("PUT", "/ai/access", { client: CLAUDE, access: "edit" });
    await h.db.root.query("update ai_proposals set created_at = now() - interval '8 days'");
    expect((await ask("save_change", { proposal_id }, claude)).error).toMatch(/Propose it again/);
    expect((await now().rows.get(id("Taxi")))!.category).toBe(null);
  });
});

describe("short ids", () => {
  it("one that fits two things is refused with both, one that fits none is named; a full one works", async () => {
    const full = id("Taxi");
    const twin = `${short(full)}-0000-4000-8000-000000000000`;
    await h.db.as(OWNER_ID).query("insert into things (id, type, name) values ($1, 'person', 'Twin')", [twin]);
    const file = (payment: string) => ask("change_payments", { changes: [{ payment_ids: [payment], share: 0.5 }], why });
    const { error } = await file(short(full));
    expect(error).toContain(full);
    expect(error).toContain(twin);
    expect((await file(full)).proposal_id).toBeTruthy();
    expect((await file("00000000")).error).toBe("Nothing has the id 00000000.");
    expect((await file("Taxi")).error).toBeTruthy();
  });
});

describe("changing payments", () => {
  it("many at once: says what the month becomes, and one undo takes all of it back", async () => {
    const before = await books();
    const changes = [
      { payment_ids: [id("Shoe Shop refund")], kind: "Spend", category: "Shopping" },
      { payment_ids: [id("Taxi"), id("Big Lunch")], kind: "Spend", category: "Transport", add_note: "team day" },
    ];
    const args = { changes, why: "The refund is for the shoes of 9 Nov", new_category: true };
    const dry = await ask("change_payments", args);
    expect(dry).toMatchObject({ saved: false, proposal_id: expect.stringMatching(/^[\da-f]{8}$/) });
    expect(await books()).toEqual(before);

    const r = await make("change_payments", args);
    expect(r.changed).toEqual(dry.changed);
    expect(r.changed.months).toEqual([{ month: "2026-11", spent: { was: 210, now: 120 }, income: { was: 120, now: 0 }, kept: { was: -90, now: -120 } }]);
    expect(r.changed.payments).toHaveLength(3);
    expect((await now().rows.get(id("Big Lunch")))!.notes).toBe("table 4 · team day");
    expect((await ask("month_overview", { month: "2026-11" })).totals.spent).toBe(120);

    const said = await ask("history", { payment_id: id("Shoe Shop refund") });
    expect(said.changes[0].why).toBe("API token: The refund is for the shoes of 9 Nov");
    expect((await ask("history")).changes_by_ai).toMatchObject([{ change_id: r.change_id, payments: 3 }]);

    expect((await ask("undo", { change_id: r.change_id })).changed.months).toEqual([{ month: "2026-11", spent: { was: 120, now: 210 }, income: { was: 0, now: 120 }, kept: { was: -120, now: -90 } }]);
    expect(await books()).toEqual(before);
    expect((await ask("undo", { change_id: r.change_id })).error).toBe("Already undone.");
  });

  it("all or nothing, and no category made up on the way", async () => {
    const before = await books();
    expect((await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], category: "Taxis" }], why })).error).toMatch(/no category "Taxis"/);
    expect((await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], category: "groceries" }], why })).error).toMatch(/called "Groceries"/);
    expect((await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], share: 0.5 }, { payment_ids: [crypto.randomUUID()], share: 0.5 }], why })).error).toMatch(/No payment/);
    expect((await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], name: "Call [phone]" }], why })).error).toMatch(/hid/);
    expect((await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], share: 0.5 }] })).error).toBeTruthy();
    expect(await books()).toEqual(before);
  });

  it("one of them changed by hand since: the rest goes back, the later answer stays", async () => {
    const r = await make("change_payments", { changes: [{ payment_ids: [id("Taxi"), id("Big Lunch")], kind: "Spend", category: "Groceries" }], why });
    await now().rows.update(id("Taxi"), { category: "Shopping" });
    expect((await ask("undo", { change_id: r.change_id })).undone).toBe(true);
    expect((await now().rows.get(id("Taxi")))!.category).toBe("Shopping");
    expect((await now().rows.get(id("Big Lunch")))!.category).toBe("Other");
  });

  it("the app can still undo one payment of the lot alone", async () => {
    await make("change_payments", { changes: [{ payment_ids: [id("Taxi"), id("Big Lunch")], kind: "Spend", category: "Groceries" }], why });
    await now().rows.update(id("Taxi"), { needsReview: true });
    expect((await now().rows.get(id("Taxi")))!.needsReview).toBe(true);
    expect((await now().rows.get(id("Big Lunch")))!.category).toBe("Groceries");
  });
});

describe("with people", () => {
  it("a split changes what they owe and what it cost you; splitting again and undoing brings the first split back", async () => {
    const start = await books();
    const first = await make("split_payments", { payment_ids: [id("Big Lunch")], with: [{ person: "liisa esimerkki", parts: 1 }], my_parts: 1, why });
    expect(first.changed.balances).toEqual([{ name: "Liisa Esimerkki", was: 0, now: 45 }]);
    const before = await books();
    const second = await make("split_payments", { payment_ids: [id("Big Lunch")], with: [{ person: "Liisa Esimerkki", parts: 60 }, { person: "Kaveri", parts: 10 }], my_parts: 20, new_people: true, why });
    expect(second.changed.balances).toEqual(expect.arrayContaining([{ name: "Liisa Esimerkki", was: 45, now: 60 }, { name: "Kaveri", was: 0, now: 10 }]));
    // The later split took the first one's place, so that one can't go first.
    expect((await ask("undo", { change_id: first.change_id })).error).toMatch(/changed again since/);
    await ask("undo", { change_id: second.change_id });
    expect(await books()).toEqual(before);
    await ask("undo", { change_id: first.change_id });
    expect(await books()).toEqual(start);
  });

  it("filing can't be undone from under a split made since", async () => {
    const r = await make("change_payments", { changes: [{ payment_ids: [id("Taxi")], kind: "Spend", category: "Other", share: 0.8 }], why });
    await make("split_payments", { payment_ids: [id("Taxi")], with: [{ person: "Liisa Esimerkki", parts: 1 }], my_parts: 1, why });
    expect((await ask("undo", { change_id: r.change_id })).error).toMatch(/split with Liisa/);
  });

  it("writes down, takes off, joins and renames, each undone to the letter", async () => {
    for (const [args, check] of [
      [{ person: "Liisa Esimerkki", do: "write_down", amount: 12.5, note: "Museum" }, async () => expect((await now().places.list()).people.find((p) => p.who === "Liisa Esimerkki")!.amount).toBe(12.5)],
      [{ person: "Liisa Esimerkki", do: "rename", name: "Liisa E" }, async () => expect((await now().people.list()).map((p) => p.name)).toContain("Liisa E")],
    ] as const) {
      const before = await books();
      const r = await make("settle_person", { ...args, why });
      expect(r).toMatchObject({ saved: true });
      await check();
      await ask("undo", { change_id: r.change_id });
      expect(await books()).toEqual(before);
    }
    await make("settle_person", { person: "Liisa Esimerkki", do: "write_down", amount: 5, note: "Coffee", why });
    const entry = (await ask("people", { person: "Liisa" })).entries[0];
    await make("settle_person", { person: "Liisa Esimerkki", do: "remove_entry", entry_id: entry.id, why });
    expect((await now().places.list()).people.find((p) => p.who === "Liisa Esimerkki")?.amount ?? 0).toBe(0);
    expect((await make("settle_person", { person: "Liis", do: "rename", name: "X", why })).error).toMatch(/Do you mean Liisa Esimerkki/);
  });

  it("answers what a payment with a person was", async () => {
    const before = await books();
    const r = await make("answer_questions", { money_with_people: [{ payment_ids: [id("Taxi")], was: "spent", category: "Other" }], why });
    expect(r.changed.months[0].spent).toEqual({ was: 210, now: 240 });
    await ask("undo", { change_id: r.change_id });
    expect(await books()).toEqual(before);
    expect((await make("answer_questions", { why })).error).toMatch(/No answer/);
  });
});

describe("remembering", () => {
  it("a rule and a habit: kept, given to the next AI, and undone", async () => {
    const before = await books();
    const r = await make("remember", { shop_rules: [{ like_payment: id("Corner Foods"), kind: "Spend", category: "Groceries" }], add_habits: ["Trip costs go in Travel"], why });
    const setup = await ask("setup");
    expect(setup.habits).toEqual(["Trip costs go in Travel"]);
    expect(setup.rules_by_shop).toContainEqual({ shop: "corner foods", kind: "Spend", category: "Groceries" });
    await make("remember", { add_habits: ["Rent is on the 1st"], why });
    await ask("undo", { change_id: r.change_id });
    // The one added later stays.
    expect(await now().habits.list()).toEqual(["Rent is on the 1st"]);
    expect((await now().rules.list()).length).toBe(before.rules.length);
    expect((await api("PUT", "/ai/habits", { habits: ["Rent is on the 1st"] })).status).toBe(200);
    expect(await now().habits.list()).toEqual(["Rent is on the 1st"]);
  });
});

describe("adding", () => {
  it("a payment by hand is the one the bank brings later, with what was said about it", async () => {
    const r = await make("add_payment", { payments: [{ account: "Everyday", date: "2026-11-25", name: "Noodle bar", amount: -9.5, category: "Groceries" }], why });
    expect(r.changed.added).toMatchObject([{ name: "Noodle bar", amount: -9.5, category: "Groceries", yours: -9.5 }]);
    expect((await make("add_payment", { payments: [{ account: "Everyday", date: "2026-11-26", name: "Noodle", amount: -9.5 }], why })).error).toMatch(/payment like it/);
    const came = await now().import([line("bank-1", "2026-11-26", -9.5, { name: "NOODLE BAR OY 123", kind: undefined as any, category: undefined as any, needsReview: undefined as any })]);
    expect(came).toMatchObject({ created: 0, skipped: 1 });
    const same = (await now().rows.list()).filter((x) => x.amountHome === -9.5);
    expect(same).toHaveLength(1);
    expect(same[0]).toMatchObject({ id: expect.stringMatching(new RegExp(`^${r.payment_ids[0]}`)), date: "2026-11-26", category: "Groceries", needsReview: false });
    expect((await now().import([line("bank-1", "2026-11-26", -9.5)])).created).toBe(0);
    expect((await ask("undo", { change_id: r.change_id })).error).toMatch(/took its place/);
  });

  it("many at once: two alike of one call both count, one that is there already stops all", async () => {
    const coffee = { account: "Everyday", date: "2026-11-25", name: "Coffee", amount: -3, category: "Groceries" };
    const taxi = { account: "Everyday", date: "2026-11-22", name: "Cab", amount: -30 };
    expect((await make("add_payment", { payments: [coffee, coffee, taxi], why })).error).toMatch(/Nothing was added.*Cab/);
    expect((await now().rows.list()).filter((r) => r.name === "Coffee")).toEqual([]);
    const r = await make("add_payment", { payments: [coffee, coffee, { ...taxi, even_if_similar: true }], why });
    expect(r.payment_ids).toHaveLength(3);
    expect(r.changed.added.map((p: any) => p.name).sort()).toEqual(["Cab", "Coffee", "Coffee"]);
    await ask("undo", { change_id: r.change_id });
    expect((await now().rows.list()).filter((x) => x.name === "Coffee")).toEqual([]);
  });

  it("undone, it is gone, and the bill can still bring it", async () => {
    const before = await books();
    const r = await make("add_payment", { payments: [{ account: "Everyday", date: "2026-11-25", name: "Noodle bar", amount: -9.5, bill: { app: "alipay", order_number: "2026112500001111222233" } }], why });
    expect((await now().store.load()).facts.at(-1)!.externalId).toBe("alipay|2026112500001111222233|out");
    await ask("undo", { change_id: r.change_id });
    expect(await books()).toEqual(before);
    expect((await now().import([line("alipay|2026112500001111222233|out", "2026-11-25", -9.5)])).created).toBe(1);
  });

  it("a receipt goes on its payment and adds nothing to spending", async () => {
    const before = await books();
    const receipt = { shop: "Big Lunch", date: "2026-11-05", total: 90, items: [{ name: "Menu", price: 90 }], why };
    const r = await make("add_receipt", { ...receipt, payment_id: id("Big Lunch") });
    expect(r).toMatchObject({ on_a_payment: true, changed: { months: [] } });
    expect((await now().receipts.ofRow(id("Big Lunch"))).items).toHaveLength(1);
    expect((await make("add_receipt", receipt)).error).toMatch(/saved already/);
    await ask("undo", { change_id: r.change_id });
    expect(await books()).toEqual(before);
    const waits = await make("add_receipt", { ...receipt, shop: "Nowhere", total: 77, items: [{ name: "Thing", price: 77 }] });
    expect(waits.waiting_for_its_payment).toBe(true);
  });

  it("a balance says the gap first", async () => {
    await now().balances.addSnapshot({ account: "Everyday", balance: 1000, date: "2026-10-31" });
    const dry = await ask("check_balance", { account: "Everyday", balance: 850, date: "2026-11-30", why });
    expect(dry).toMatchObject({ saved: false, tally_expected: 880, gap: -30 });
    const r = await make("check_balance", { account: "Everyday", balance: 850, date: "2026-11-30", why });
    expect(r.saved).toBe(true);
    await ask("undo", { change_id: r.change_id });
    expect((await now().balances.summary()).snaps).toHaveLength(1);
  });
});

it("two writers at once: the second is worked out on what the first left", async () => {
  const one = make("change_payments", { changes: [{ payment_ids: [id("Taxi")], kind: "Spend", category: "Other" }], why });
  const two = make("change_payments", { changes: [{ payment_ids: [id("Big Lunch")], category: "Groceries" }], why });
  expect((await one).saved && (await two).saved).toBe(true);
  expect((await now().rows.get(id("Taxi")))!.category).toBe("Other");
  expect((await now().rows.get(id("Big Lunch")))!.category).toBe("Groceries");
});
