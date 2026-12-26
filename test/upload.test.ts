/** The link an AI gives its user to upload a bill (src/worker/routes/upload.ts): what it can do, what it can't, and taking the import back. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";
import { line } from "./helpers/rows";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
vi.mock("../src/worker/migrate", async (orig) => ({ ...(await orig<any>()), ensureSchema: async () => {} }));
import { createUpload } from "../src/core/db/uploads";
import { OWNER_ID } from "../src/core/db/client";
import { neonStore } from "../src/core/db/neon-store";
import { userForLogin } from "../src/core/users";
import { createWorker } from "../src/worker/entry";

const { app } = createWorker();
const PAGE = "https://tally.test/u";
const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", MCP_URL: "https://tally.test/mcp", UPLOAD_PAGE: PAGE } as any;
const CLAUDE = "https://claude.ai/oauth/client.json";

const rpc = async (method: string, params: unknown, e = env) => {
  const res = await app.request("https://tally.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: "Bearer t" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, e);
  const text = await res.text();
  return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
};
const ask = async (name: string, args = {}) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text);
const up = async (token: string, method: string, path = "", body?: unknown) => {
  const res = await app.request(`https://tally.test/upload${path}`, { method, headers: { "x-upload-token": token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }, env);
  return { status: res.status, body: (await res.json()) as any };
};
const api = (method: string, path: string, body?: unknown) => app.request(`https://tally.test/api${path}`, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }, env);
const now = () => neonStore(h.db.as(OWNER_ID));
const books = async () => ({
  rows: (await now().rows.list()).map((r) => ({ ...r, counted: undefined })),
  months: (await now().report()).months,
  balances: (await now().balances.summary("2026-12-20")).summary.accounts.map((a: any) => [a.account, a.balance]),
});
const link = async () => (await ask("upload_link", { why: "The December statement" })).url.split("#")[1] as string;

const csv = (lines: string[]) => ["Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance", ...lines].join("\n");
const pay = (day: string, name: string, amount: number, balance: number) => `Card Payment,Current,${day} 10:00:00,${day} 12:00:00,${name},${amount.toFixed(2)},0.00,EUR,COMPLETED,${balance.toFixed(2)}`;
const file = { name: "december.csv", text: csv([pay("2026-11-05", "Corner Foods", -40, 500), pay("2026-12-02", "Corner Foods", -25, 475), pay("2026-12-03", "Secret Shop", -10, 465)]) };

beforeEach(async () => {
  h.db = await testDb();
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
  // The 5 November line is there already, named and filed by the user.
  await now().import([{ ...line("x", "2026-11-05", -40, { name: "Corner Foods", category: "Groceries" }), account: "Revolut", importId: "revolut|Revolut|Current|2026-11-05 10:00:00|-40.00|Corner Foods" }]);
});

describe("what a link does", () => {
  it("shows what is new, takes it in, and closes", async () => {
    const token = await link();
    const page = await up(token, "GET");
    expect(page.body).toMatchObject({ app: "API token", why: "The December statement", expiresAt: expect.any(String) });
    expect(page.body.sources).toContainEqual({ id: "revolut", label: "Revolut" });
    const { body: seen } = await up(token, "POST", "/preview", { files: [file] });
    expect(seen.files[0]).toMatchObject({ bank: "revolut", from: "2026-11-05", to: "2026-12-03", fresh: 2, duplicates: 1 });
    expect((await now().rows.list()).length).toBe(1);
    const { body: done } = await up(token, "POST", "/statement", { ...file, bank: "revolut" });
    expect(done).toEqual({ created: 2, errors: [], unread: [], from: "2026-11-05" });
    expect((await up(token, "POST", "/finish", { from: done.from })).body).toEqual({ ok: true });
    expect((await now().rows.list()).length).toBe(3);
    for (const [m, p, b] of [["GET", ""], ["POST", "/preview", { files: [file] }], ["POST", "/statement", { ...file, bank: "revolut" }]] as const) expect((await up(token, m, p, b)).status).toBe(404);
  });

  it("is one change of that app, undone as a whole, whatever number of steps it took", async () => {
    const before = await books();
    const token = await link();
    for (const days of [{ from: "2026-11-01", to: "2026-11-30" }, { from: "2026-12-01", to: "2026-12-02" }, { from: "2026-12-03", to: "2026-12-31" }]) expect((await up(token, "POST", "/statement", { ...file, bank: "revolut", days })).status).toBe(200);
    await up(token, "POST", "/finish", { from: "2026-12-02" });
    const { changes } = (await (await api("GET", "/ai")).json()) as any;
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ app: "API token", tool: "upload_link", why: "The December statement" });
    expect(changes[0].did.added.map((p: any) => p.name).sort()).toEqual(["Corner Foods", "Secret Shop"]);
    expect(changes[0].did.payments).toEqual([]);
    const { changes_by_ai } = await ask("history");
    expect(changes_by_ai[0]).toMatchObject({ why: "The December statement", payments: 2 });
    await ask("undo", { change_id: changes_by_ai[0].change_id });
    expect(await books()).toEqual(before);
    // Taken back is not "already there": the same file can come in again.
    expect((await up(await link(), "POST", "/preview", { files: [file] })).body.files[0].fresh).toBe(2);
  });

  it("a big import keeps the first payments by name and counts the rest", async () => {
    const many = { name: "year.csv", bank: "revolut", text: csv(Array.from({ length: 130 }, (_, i) => pay(`2026-${String(1 + (i % 10)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`, `Shop ${i}`, -1 - i, 1000))) };
    const before = await books();
    const token = await link();
    await up(token, "POST", "/statement", many);
    await up(token, "POST", "/finish", { from: "2026-01-01" });
    const [change] = ((await (await api("GET", "/ai")).json()) as any).changes;
    expect([change.did.added.length, change.did.more, change.did.payments.length]).toEqual([50, 80, 0]);
    expect((await ask("history")).changes_by_ai[0].payments).toBe(130);
    expect((await api("POST", `/ai/changes/${change.id}/undo`)).status).toBe(200);
    expect(await books()).toEqual(before);
  });
});

it("a wallet's bill, whose account opens with it: undone, the account goes too", async () => {
  const text = ["------------------------", "导出信息：", "起始时间：[2026-01-01 00:00:00]    终止时间：[2026-03-31 23:59:59]", "------------------------支付宝（中国）网络技术有限公司  电子客户回单------------------------", "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注,", "2026-01-05 12:30:00,餐饮美食,小面馆,abc***@x.test,牛肉面,支出,78.00,余额宝,交易成功,2026010522001,M1\t,,"].join("\r\n");
  const accounts = async () => (await now().accounts.list()).map((a) => a.name);
  const [before, had] = [await books(), await accounts()];
  const token = await link();
  const { body } = await up(token, "POST", "/preview", { files: [{ name: "alipay.csv", text }] });
  expect(body.files[0]).toMatchObject({ bank: "alipay", fresh: 1, waits: true, cards: [{ name: "余额宝", lines: 1 }] });
  const done = (await up(token, "POST", "/statement", { name: "alipay.csv", text, bank: "alipay" })).body;
  await up(token, "POST", "/finish", { from: done.from });
  expect((await accounts()).length).toBe(had.length + 1);
  await ask("undo", { change_id: (await ask("history")).changes_by_ai[0].change_id });
  expect(await accounts()).toEqual(had);
  expect(await books()).toEqual(before);
  // Brought in again, it is the same account, waiting as the first time.
  expect((await up(await link(), "POST", "/statement", { name: "alipay.csv", text, bank: "alipay" })).body.created).toBe(1);
  expect((await now().accounts.list()).filter((a) => !had.includes(a.name))).toMatchObject([{ name: "China", countsFrom: null }]);
});

describe("a link in the wrong hands", () => {
  it("tells nothing about the user's books", async () => {
    await now().rules.save({ merchant: "secret shop", kind: "Spend", category: "Housing", share: null });
    const token = await link();
    const said = JSON.stringify([(await up(token, "GET")).body, (await up(token, "POST", "/preview", { files: [file] })).body]);
    expect(said).not.toMatch(/Housing|Groceries|Corner Foods|category|"kind"|"rows"|missing/);
    // It is no key to anything else.
    for (const path of ["/api/ledger", "/api/ai", "/api/import/preview", "/mcp"]) expect((await app.request(`https://tally.test${path}`, { method: "GET", headers: { "x-upload-token": token, authorization: `Bearer ${token}` } }, env)).status, path).toBe(401);
  });

  it("stops when it is old, when it is asked too often, and when the app may no longer change things", async () => {
    const made = async () => (await createUpload(h.db.as(OWNER_ID), { client: CLAUDE, why: "a bill" })).token;
    const token = await made();
    expect((await up(token, "GET")).status).toBe(404);
    await api("PUT", "/ai/access", { client: CLAUDE, access: "edit" });
    expect((await up(token, "GET")).body.app).toBe("Claude");
    await api("PUT", "/ai/access", { client: CLAUDE, access: "off" });
    expect((await up(token, "GET")).status).toBe(404);
    await api("PUT", "/ai/access", { client: CLAUDE, access: "edit" });
    await h.db.root.query("update upload_links set calls = 300");
    expect((await up(token, "GET")).status).toBe(404);
    const old = await made();
    await h.db.root.query("update upload_links set expires_at = now() - interval '1 minute', calls = 0");
    expect((await up(old, "GET")).status).toBe(404);
    for (const wrong of ["", "x", "x".repeat(43)]) expect((await up(wrong, "GET")).status).toBe(404);
  });

  it("the secret is stored nowhere, and the import lands with the one who asked for it", async () => {
    const token = await link();
    expect(JSON.stringify(await h.db.root.query("select * from upload_links"))).not.toContain(token);
    const bea = await userForLogin(h.db.root, { id: "auth-bea", email: "bea@x.test" });
    await up(token, "POST", "/statement", { ...file, bank: "revolut" });
    expect((await neonStore(h.db.as(bea)).rows.list()).length).toBe(0);
    expect(await h.db.as(bea).query("select * from upload_links")).toEqual([]);
  });
});

it("without an upload page there is no such tool", async () => {
  const names = async (e: any) => (await rpc("tools/list", {}, e)).tools.map((t: any) => t.name);
  expect(await names(env)).toContain("upload_link");
  expect(await names({ ...env, UPLOAD_PAGE: undefined })).not.toContain("upload_link");
});
