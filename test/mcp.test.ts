/** What an AI connected over MCP can reach (src/worker/mcp): whose data, with which token, and what is left out. */
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";
import { line } from "./helpers/rows";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
vi.mock("../src/worker/migrate", async (orig) => ({ ...(await orig<any>()), ensureSchema: async () => {} }));
import { OWNER_ID } from "../src/core/db/client";
import { neonStore } from "../src/core/db/neon-store";
import { linkLogin, userForLogin } from "../src/core/users";
import { createWorker } from "../src/worker/entry";

const { app } = createWorker();
const ISSUER = "https://auth.test/neondb/auth";
const MCP_URL = "https://tally.test/mcp";
const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", NEON_AUTH_URL: ISSUER, MCP_URL } as any;
const IBAN = "FI00 1111 1111 1111 11";

let key: CryptoKey;
let jwks: unknown;
beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  key = pair.privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" }] };
});

const tokenFor = (sub: string, o: { iss?: string; aud?: string; exp?: string } = {}) =>
  new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "k1" }).setSubject(sub).setIssuer(o.iss ?? ISSUER).setAudience(o.aud ?? MCP_URL).setIssuedAt().setExpirationTime(o.exp ?? "1h").sign(key);

const rpc = (method: string, params: unknown, headers: Record<string, string>, e = env) =>
  app.request(MCP_URL, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, e);
/** The answer, whether it came as JSON or as one event. */
const answer = async (res: Response) => {
  const text = await res.text();
  return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
};
const ask = async (name: string, args: Record<string, unknown> = {}, token = "t") => {
  const res = await rpc("tools/call", { name, arguments: args }, { authorization: `Bearer ${token}` });
  expect(res.status).toBe(200);
  const r = await answer(res);
  return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
};

let store: ReturnType<typeof neonStore>;
let ids: Map<string, string>;
beforeEach(async () => {
  h.db = await testDb();
  await linkLogin(h.db.root, "auth-owner", OWNER_ID);
  await userForLogin(h.db.root, { id: "auth-bea", email: "bea@x.test" });
  vi.stubGlobal("fetch", async (url: string | URL | Request) => (String(url instanceof Request ? url.url : url) === `${ISSUER}/.well-known/jwks.json` ? Response.json(jwks) : new Response("{}", { status: 500 })));
  store = neonStore(h.db);
  await store.import([
    line("a", "2026-10-05", -40, { name: "Corner Foods", category: "Groceries" }),
    line("b", "2026-11-05", -90, { name: "Corner Foods", category: "Groceries" }),
    line("c", "2026-11-09", -120, { name: "Shoe Shop", category: "Shopping" }),
    line("d", "2026-11-20", 120, { name: "Shoe Shop refund", kind: "Spend", category: "Shopping" }),
    line("e", "2026-11-21", -55.5, { name: `To Liisa Esimerkki ${IBAN}`, category: "Other", notes: "call +358 40 123 4567, liisa@example.test" }),
  ]);
  ids = new Map((await store.rows.list()).map((r) => [r.name, r.id]));
});

describe("who gets in", () => {
  it("is off until the server says where it is", async () => {
    const off = { ...env, MCP_URL: undefined };
    expect((await rpc("tools/list", {}, { authorization: "Bearer t" }, off)).status).toBe(404);
    expect((await app.request("https://tally.test/.well-known/oauth-protected-resource/mcp", {}, off)).status).toBe(404);
  });

  it("without a token says where to sign in, and a browser's cookie is no token", async () => {
    for (const headers of [{}, { cookie: "session=owner" }] as Record<string, string>[]) {
      const res = await rpc("tools/list", {}, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain('resource_metadata="https://tally.test/.well-known/oauth-protected-resource/mcp"');
    }
    const about = (await (await app.request("https://tally.test/.well-known/oauth-protected-resource/mcp", {}, env)).json()) as any;
    expect(about).toMatchObject({ resource: MCP_URL, authorization_servers: [ISSUER] });
  });

  it("takes an account's token made for this address by our provider, and no other", async () => {
    expect((await ask("find_payments", { to: "2026-12-01" }, await tokenFor("auth-owner"))).found).toBe(5);
    const other = await generateKeyPair("EdDSA");
    const forged = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "k1" }).setSubject("auth-owner").setIssuer(ISSUER).setAudience(MCP_URL).setExpirationTime("1h").sign(other.privateKey);
    for (const bad of [await tokenFor("auth-owner", { iss: "https://auth.test/other/auth" }), await tokenFor("auth-owner", { aud: "https://tally.test" }), await tokenFor("auth-owner", { exp: "-1h" }), forged, "nonsense"])
      expect((await rpc("tools/list", {}, { authorization: `Bearer ${bad}` })).status).toBe(401);
  });

  it("an account sees its own tally only, and one without a tally gets none made", async () => {
    const bea = await tokenFor("auth-bea");
    expect((await ask("find_payments", { to: "2026-12-01" }, bea)).found).toBe(0);
    expect(await ask("history", { payment_id: ids.get("Shoe Shop") }, bea)).toEqual({ changes: [] });
    const users = () => h.db.root.query("select count(*)::int as n from users");
    const before = await users();
    expect((await rpc("tools/list", {}, { authorization: `Bearer ${await tokenFor("auth-new")}` })).status).toBe(403);
    expect(await users()).toEqual(before);
  });
});

describe("what it answers", () => {
  it("says which tools read and which change", async () => {
    const { tools } = await answer(await rpc("tools/list", {}, { authorization: "Bearer t" }));
    const names = (hints: object) => tools.filter((t: any) => Object.entries(hints).every(([k, v]) => t.annotations[k] === v)).map((t: any) => t.name);
    const proposes = ["change_payments", "split_payments", "answer_questions", "settle_person", "remember", "add_payment", "add_receipt", "check_balance"];
    expect(names({ readOnlyHint: true })).toEqual(["month_overview", "find_payments", "people", "to_do", "accounts", "net_worth", "subscriptions", "history", "setup", ...proposes]);
    expect(names({ readOnlyHint: false, destructiveHint: true, idempotentHint: true })).toEqual(["save_change", "undo"]);
  });

  it("a user who calls too often waits, others don't", async () => {
    const keys: string[] = [];
    const MCP_LIMIT = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: key !== "token" }) };
    const res = await app.request(MCP_URL, { method: "POST", headers: { authorization: "Bearer t" } }, { ...env, MCP_LIMIT });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await app.request(MCP_URL, { method: "POST", headers: { authorization: `Bearer ${await tokenFor("auth-owner")}` } }, { ...env, MCP_LIMIT })).status).not.toBe(429);
    expect(keys).toEqual(["token", "auth-owner"]);
  });

  it("every tool answers, and none changes anything", async () => {
    const all = () => h.db.query("select (select count(*) from facts)::int as f, (select count(*) from judgments)::int as j, (select count(*) from things)::int as t");
    const before = await all();
    for (const [name, args] of [["month_overview", {}], ["people", {}], ["to_do", {}], ["accounts", {}], ["net_worth", { from: "2026-11-01" }], ["subscriptions", {}], ["setup", {}], ["find_payments", {}], ["history", { month: "2026-11", since: "2026-01-01" }]] as const) expect(await ask(name, args), name).not.toHaveProperty("error");
    expect(await all()).toEqual(before);
  });

  it("two months: the difference by category, with the payments behind it", async () => {
    const r = await ask("month_overview", { month: "2026-11", compare_to: "2026-10" });
    expect(r.totals.spent).toBe(145.5);
    expect(r.compared_with.spent).toBe(40);
    expect(r.spent_difference).toBe(105.5);
    expect(r.differences.map((d: any) => [d.category, d.difference])).toEqual([["Other", 55.5], ["Groceries", 50]]);
    expect(r.differences[1].payments).toEqual({ "2026-11": [{ id: expect.any(String), date: "2026-11-05", name: "Corner Foods", cost: 90 }], "2026-10": [{ id: expect.any(String), date: "2026-10-05", name: "Corner Foods", cost: 40 }] });
  });

  it("a category paid back past 0 stays in the comparison, so the differences add up", async () => {
    await store.import([
      line("g", "2026-10-07", -30, { name: "City Transit", category: "Travel" }),
      line("h", "2026-10-20", 250, { name: "Airline refund", kind: "Spend", category: "Travel" }),
      line("i", "2026-10-22", 15, { name: "Old refund", kind: "Spend", category: "Nothing Else Here" }),
      line("j", "2026-11-23", -70, { name: "City Transit", category: "Travel" }),
    ]);
    const add = (list: any[], k: string) => list.reduce((s, x) => s + x[k], 0);
    const r = await ask("month_overview", { month: "2026-11", compare_to: "2026-10" });
    expect(r.differences.find((d: any) => d.category === "Travel")).toMatchObject({ "2026-10": -220, "2026-11": 70, difference: 290 });
    expect(add(r.differences, "difference")).toBeCloseTo(r.spent_difference, 2);
    const oct = await ask("month_overview", { month: "2026-10" });
    expect(oct.totals.spent).toBe(-195);
    expect(add(oct.by_category, "amount")).toBeCloseTo(-195, 2);
    expect(oct.totals.kept).toBe(195);
  });

  it("money that only moved is not called yours", async () => {
    await store.import([line("m", "2026-11-24", 150, { name: "From Rainy Day", kind: "Move", category: "Transfers", to: "Rainy Day" })]);
    const [p] = (await ask("find_payments", { text: "rainy" , to: "2026-12-01" })).payments;
    expect(p.moved).toBe("from Rainy Day");
    expect(p).not.toHaveProperty("yours");
  });

  it("net worth: what bank lines and balance checks changed adds up", async () => {
    await store.balances.addSnapshot({ account: "Everyday", date: "2026-10-31", balance: 1000, currency: "EUR", source: "manual", expected: null, gap: null, note: "" } as any);
    const r = await ask("net_worth", { from: "2026-11-01", to: "2026-11-30" });
    expect(r.start.worth).toBe(1000);
    expect(r.change).toBe(-145.5);
    expect(r.from_payments).toBe(-145.5);
    expect(r.biggest_days.map((d: any) => d.change)).toEqual(expect.arrayContaining([-120, 120, -90, -55.5]));
  });

  it("finds by amount and words, and counts what the list leaves out", async () => {
    const refund = await ask("find_payments", { amount: 120, to: "2026-12-01" });
    expect(refund.payments.map((p: any) => p.amount)).toEqual([120, -120]);
    expect(refund.spent).toBe(0);
    const foods = await ask("find_payments", { text: "corner", to: "2026-12-01", limit: 1 });
    expect(foods).toMatchObject({ found: 2, spent: 130, left_out: 1 });
    expect((await ask("find_payments", { from: "2026-12-02", to: "2026-12-01" })).error).toMatch(/after/);
  });

  it("many months, and many shops, in one call", async () => {
    const r = await ask("month_overview", { month: "2026-11", months: 12 });
    const [oct, nov] = await Promise.all(["2026-10", "2026-11"].map((month) => ask("month_overview", { month })));
    expect(r.months).toEqual([oct.totals, nov.totals]);
    for (const m of [oct, nov]) for (const c of m.by_category) expect(r.by_category[c.category][m.totals.month]).toBe(c.amount);
    expect((await ask("month_overview", { month: "2026-11", months: 3, compare_to: "2026-10" })).error).toMatch(/not both/);
    const found = await ask("find_payments", { text: ["corner", "SHOE"], to: "2026-12-01", sort: "biggest" });
    expect(found.payments.map((p: any) => Math.abs(p.amount))).toEqual([120, 120, 90, 40]);
    expect(found.spent_by_month).toEqual({ "2026-10": 40, "2026-11": 90 });
  });

  it("setup names the accounts, and the general rules only when asked", async () => {
    const s = await ask("setup");
    expect(s.accounts).toContainEqual({ name: "Everyday", currency: "EUR" });
    expect(s).not.toHaveProperty("other_rules");
    expect(await ask("setup", { all_rules: true })).toHaveProperty("other_rules");
  });

  it("tells what was changed, from what, and by whom", async () => {
    const id = ids.get("Shoe Shop")!;
    await store.rows.update(id, { category: "Gifts" });
    const { changes } = await ask("history", { payment_id: id });
    expect(changes[0]).toMatchObject({ by: "the user", changed: expect.arrayContaining([{ what: "category", before: "Shopping", now: "Gifts" }]) });
  });

  it("a person's balance is the sum of the entries it lists", async () => {
    const p = await store.people.create({ name: "Robin", relation: "friend", aliases: [] });
    await store.debts.split(ids.get("Corner Foods")!, { people: [{ personId: p.id, weight: 1 }], myWeight: 1 } as any);
    expect((await ask("people")).people.find((x: any) => x.name === "Robin").latest).toEqual([expect.objectContaining({ name: "Corner Foods" })]);
    const all = await ask("people");
    const one = await ask("people", { person: "robin" });
    expect(all.people).toContainEqual(expect.objectContaining({ name: "Robin", balance: one.balance }));
    expect(one.balance).toBeGreaterThan(0);
    expect(one.entries.reduce((s: number, e: any) => s + e.amount, 0)).toBeCloseTo(one.balance, 2);
    expect((await ask("people", { person: "nobody" })).error).toMatch(/Nobody/);
  });

  it("a month that was over: what came in late is told once, not again as changes", async () => {
    const r = await ask("history", { month: "2026-11", since: "2026-01-01" });
    expect(r.came_in_late).toMatchObject({ payments: 4, sum_of_amounts: -145.5, left_out: 0 });
    expect(Math.abs(r.came_in_late.list[0].amountHome)).toBe(120);
    expect(r.changes).toEqual([]);
  });

  it("says when each account's lines last came in", async () => {
    const { accounts } = await ask("accounts");
    expect(accounts.find((a: any) => a.name === "Everyday")).toMatchObject({ last_payment: "2026-11-21", bank_sync: null });
  });

  it("keeps names and leaves out numbers, emails and phones", async () => {
    const { payments } = await ask("find_payments", { text: "liisa", to: "2026-12-01" });
    expect(payments[0].name).toBe("To Liisa Esimerkki …1111");
    expect(payments[0].notes).toBe("call [phone], [email]");
    expect(payments[0]).toMatchObject({ id: ids.get(`To Liisa Esimerkki ${IBAN}`)!.slice(0, 8), date: "2026-11-21", amount: -55.5 });
  });
});
