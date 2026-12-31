/**
 * One person can't reach another's data through anything the server answers: every ledger and every shared event is a
 * database of its own, and only the front says who is calling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO } from "../src/server/platform";
import { signState } from "../src/server/bank-state";
import { ledgerOf, memoryFiles, OWNER, testApp, cookieSignIn, type TestApp } from "./helpers/app";
import { line } from "./helpers/rows";

const token = { Authorization: "Bearer t" };
const as = (who: string) => ({ cookie: `session=${who}` });
let app: TestApp;
let files: ReturnType<typeof memoryFiles>;
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
const post = (path: string, headers: Record<string, string>, body: unknown = {}) => app.request(path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(async () => {
  files = memoryFiles();
  vi.stubGlobal("fetch", async () => Response.json(null, { status: 503 }));
  app = await testApp({ files, settings: { EB_APP_ID: "app", EB_PRIVATE_KEY: "key" } });
});
afterEach(() => vi.unstubAllGlobals());

describe("who is calling", () => {
  it("is what the front found out, never what the request says", async () => {
    const forged = encodeURIComponent(JSON.stringify({ by: "account", owner: true, email: null, name: null }));
    for (const path of ["/api/me", "/api/ledger", "/api/backups", "/import/revolut", "/match"]) expect((await get(path, { "x-tally-caller": forged })).status, path).toBe(401);
    expect(await (await get("/api/me", { ...as("bea"), "x-tally-caller": forged })).json()).toMatchObject({ email: "bea@x.test", owner: false });
  });

  it("a ledger or event asked without the front answers nothing", async () => {
    await get("/api/me", as("bea"));
    for (const unit of [app.unit("ledger", ledgerOf("bea")), app.unit("ledger", OWNER)]) expect((await unit.fetch(new Request("https://x.test/api/ledger", { headers: token }))).status).toBe(404);
  });

  it("what isn't a person reaches only its own path, and no path of theirs is open from outside", async () => {
    for (const path of ["/event/changed", "/event/scan", "/mail", "/plan", "/owner/load"]) for (const who of [token, as("bea"), {}]) expect((await post(path, who as Record<string, string>)).status, path).toBe(404);
    const { as: caller } = await import("../src/server/context");
    const owner = app.unit("ledger", OWNER);
    for (const by of [{ by: "link" }, { by: "app", client: "x" }, { by: "mail" }, { by: "watch" }, { by: "event", event: crypto.randomUUID() }] as const)
      for (const path of ["/api/ledger", "/api/backups", "/match"]) expect((await owner.fetch(caller(by, new Request(`https://x.test${path}`)))).status, `${by.by} ${path}`).toBe(404);
    // An event this ledger doesn't share asks nothing of it.
    expect((await owner.fetch(caller({ by: "event", event: crypto.randomUUID() }, new Request("https://x.test/event/changed", { method: "POST" })))).status).toBe(404);
  });

  it("a made-up id in a link makes no database", async () => {
    const id = crypto.randomUUID();
    expect((await get("/share", { "x-share-token": `${id}.${"x".repeat(43)}` })).status).toBe(404);
    expect((await get("/upload", { "x-upload-token": `${id}.${"x".repeat(43)}` })).status).toBe(404);
    expect(await app.front.watch([id])).toEqual({ failed: [] });
    for (const kind of ["event", "ledger"] as const) expect(await app.db(kind, id).query("select name from sqlite_master")).toEqual([]);
  });

  it("an account the app gives no ledger opens none", async () => {
    const without = await testApp({ signIn: { session: async () => ({ user: { id: "n", email: null, emailVerified: false, name: null } }) } });
    expect((await without.request("/api/ledger", { headers: as("n") })).status).toBe(403);
    // Nor does the token, when nobody said whose it is.
    expect((await (await testApp({ owner: undefined, signIn: cookieSignIn })).request("/api/ledger", { headers: token })).status).toBe(403);
  });
});

describe("two people", () => {
  it("each have their own rows, also with the same bank row id, and the demo has neither", async () => {
    await get("/api/me", as("bea"));
    const day = new Date().toISOString().slice(0, 10);
    await app.store().import([line("same-id", day, -10, { name: "Corner Foods" })]);
    await app.store(ledgerOf("bea")).import([line("same-id", day, -20, { name: "Shoe Shop" })]);
    const names = async (path: string, who: Record<string, string> = {}) => ((await (await get(path, who)).json()) as any).rows.map((r: any) => r.name);
    expect(await names("/api/ledger", token)).toEqual(["Corner Foods"]);
    expect(await names("/api/ledger", as("bea"))).toEqual(["Shoe Shop"]);
    const demo = await names("/api/ledger?demo=1", as("bea"));
    expect(demo.length).toBeGreaterThan(0);
    expect(demo).not.toContain("Shoe Shop");
    expect([...app.dbs.keys()].sort()).toEqual([`ledger ${DEMO}`, `ledger ${OWNER}`, `ledger ${ledgerOf("bea")}`].sort());
  });

  it("each have their own backups, and none without a sign-in", async () => {
    for (const who of [token, as("bea")]) expect((await post("/api/backups", who)).status).toBe(200);
    const list = async (who: Record<string, string>) => ((await (await get("/api/backups", who)).json()) as any).files.map((f: any) => f.key);
    expect((await list(token)).every((k: string) => k.includes(OWNER))).toBe(true);
    expect(await list(as("bea"))).toHaveLength(1);
    expect((await list(as("bea")))[0]).toContain(ledgerOf("bea"));
    expect((await get("/api/backups")).status).toBe(401);
    // The demo keeps no files.
    expect((await get("/api/backups?demo=1")).status).toBe(503);
  });
});

describe("receipt photos", () => {
  const uuid = "0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10";
  const receipt = (fileKey: string) => ({ date: "2026-11-30", ledgerRow: null, items: [{ item: "Milk", price: 1.2, discount: false }], fileKey });

  it("open only for the person they belong to, and can't be put on someone else's receipt to open them", async () => {
    const key = `documents/${OWNER}/2026-11-30/${uuid}`;
    await files.put(`${key}/1.jpg`, new ArrayBuffer(3), "image/jpeg");
    expect((await get(`/api/files/${key}/1.jpg`, token)).status).toBe(200);
    expect((await get(`/api/files/${key}/1.jpg`, as("bea"))).status).toBe(404);
    expect((await post("/api/receipts", as("bea"), receipt(key))).status).toBe(403);
    expect((await get(`/api/files/${key}/1.jpg`, as("bea"))).status).toBe(404);
  });

  it("saved before the key said whose they are, they open for the person whose receipt has them", async () => {
    const key = `documents/2026-11-30/${uuid}`;
    await files.put(`${key}/1.jpg`, new ArrayBuffer(3), "image/jpeg");
    await app.store().receipts.save({ date: "2026-11-30", items: [{ item: "Milk", price: 1.2 }], fileKey: key });
    expect((await get(`/api/files/${key}/1.jpg`, token)).status).toBe(200);
    expect((await get(`/api/files/${key}/1.jpg`, as("bea"))).status).toBe(404);
    expect((await post("/api/receipts", as("bea"), receipt(key))).status).toBe(403);
  });
});

describe("the bank's answer", () => {
  const finish = async (headers: Record<string, string>, ledger: string) => {
    const state = await signState("t", { aspsp: "Bank", country: "FI", ledger });
    const res = await get(`/bank/finish?code=c&state=${encodeURIComponent(state)}`, headers);
    return decodeURIComponent(res.headers.get("location")!);
  };

  it("counts only for the signed-in person who asked for it", async () => {
    const bea = ledgerOf("bea");
    expect(await finish({}, bea)).toContain("sign in to tally");
    expect(await finish(as("owner"), bea)).toContain("another account");
    // The right one gets past the check, to the bank (which these keys can't reach).
    expect(await finish(as("bea"), bea)).not.toMatch(/sign in|another account/);
  });

  it("the page the bank sends you to passes its answer on, and can't be made to say anything else", async () => {
    const html = await (await get(`/bank/callback?code=c&state="><script>x</script>`)).text();
    expect(html).toContain("0;url=/bank/finish?code=c&amp;state=");
    expect(html).not.toContain("<script>");
  });
});

it("an answer passes on the cookie that makes the session longer, also with nothing new or an error", async () => {
  const cookie = "session_token=longer; Max-Age=604800; Path=/; HttpOnly; Secure";
  const longer = await testApp({ signIn: { session: async (req) => ({ ...(await cookieSignIn.session(req))!, renew: [cookie] }) } });
  const etag = (await longer.request("/api/ledger", { headers: as("bea") })).headers.get("etag")!;
  const seen = [];
  for (const [i, path] of ["/api/ledger", "/api/ledger", "/api/import/file/none"].entries()) {
    const res = await longer.request(path, { headers: { ...as("bea"), ...(i === 1 ? { "if-none-match": etag } : {}) } });
    seen.push([res.status, res.headers.getSetCookie()]);
  }
  expect(seen).toEqual([[200, [cookie]], [304, [cookie]], [404, [cookie]]]);
});
