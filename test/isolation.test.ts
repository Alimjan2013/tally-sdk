/**
 * One user can't reach another's data through anything the Worker serves. The database's own rules are in
 * multi-user.test.ts; this is what lies outside them: whole-database backups, files, the bank callback and sign-ins.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
vi.mock("../src/worker/migrate", async (orig) => ({ ...(await orig<any>()), ensureSchema: async () => {} }));
import { signState } from "../src/core/bank/sync";
import { OWNER_ID } from "../src/core/db/client";
import { findUser, linkLogin, userForLogin, userOfLogin } from "../src/core/users";
import { openPostgres, updateSchema } from "../src/postgres";
import { createWorker } from "../src/worker/entry";

const { app } = createWorker();
const objects = new Map<string, string>();
const BACKUPS = {
  put: async (k: string, v: any) => void objects.set(k, typeof v === "string" ? v : "photo"),
  get: async (k: string) => (objects.has(k) ? { body: objects.get(k), httpMetadata: { contentType: "image/jpeg" } } : null),
  head: async () => null,
  list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ truncated: false, objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: 1, uploaded: new Date() })) }),
};
const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", NEON_AUTH_URL: "https://auth.test", BACKUPS, EB_APP_ID: "app", EB_PRIVATE_KEY: "key" } as any;
const token = { Authorization: "Bearer t" };
const as = (who: string) => ({ cookie: `session=${who}` });
const get = (path: string, headers: Record<string, string>) => app.request(`https://tally.test${path}`, { headers }, env);
const post = (path: string, headers: Record<string, string>, body: unknown = {}) =>
  app.request(`https://tally.test${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }, env);

let bea = "";
beforeEach(async () => {
  objects.clear();
  h.db = await testDb();
  bea = await userForLogin(h.db.root, { id: "auth-bea", email: "bea@x.test" });
  await linkLogin(h.db.root, "auth-owner", OWNER_ID);
  // Neon Auth: the cookie "session=<name>" is <name>@x.test.
  vi.stubGlobal("fetch", async (_url: string, init: any) => {
    const name = /session=(\w+)/.exec(init?.headers?.cookie ?? "")?.[1];
    return Response.json(name ? { user: { id: `auth-${name}`, email: `${name}@x.test` } } : null);
  });
});

describe("what spans every user is the API token's alone", () => {
  it("no account can list, make or download a backup, or use /admin; the first user's own account neither", async () => {
    expect((await post("/backup", token)).status).toBe(200);
    const { files } = (await (await get("/backups", token)).json()) as any;
    expect(files.map((f: any) => f.key.split("/")[2])).toContain("facts.csv");
    expect((await get(`/backups/${files[0].key}`, token)).status).toBe(200);
    for (const who of ["bea", "owner"]) {
      for (const path of ["/backups", `/backups/${files[0].key}`, "/admin/users"]) expect((await get(path, as(who))).status, `${who} GET ${path}`).toBe(403);
      for (const path of ["/backup", "/admin/users", "/admin/logins", "/admin/mirror-notion"]) expect((await post(path, as(who))).status, `${who} POST ${path}`).toBe(403);
    }
    expect((await get("/backups", {})).status).toBe(401);
  });
});

describe("receipt photos", () => {
  const uuid = "0b8a5b2e-55d9-4f43-9a3c-7d7f1f6f9e10";
  const receipt = (fileKey: string) => ({ date: "2026-11-30", ledgerRow: null, items: [{ item: "Milk", price: 1.2, discount: false }], fileKey });

  it("open only for the user they belong to, and can't be put on someone else's receipt to open them", async () => {
    const key = `documents/${OWNER_ID}/2026-11-30/${uuid}`;
    objects.set(`${key}/1.jpg`, "photo");
    expect((await get(`/api/files/${key}/1.jpg`, token)).status).toBe(200);
    expect((await get(`/api/files/${key}/1.jpg`, as("bea"))).status).toBe(404);
    expect((await post("/api/receipts", as("bea"), receipt(key))).status).toBe(403);
    expect((await get(`/api/files/${key}/1.jpg`, as("bea"))).status).toBe(404);
  });

  it("saved before the key said whose they are, they open for the user whose receipt has them", async () => {
    const key = `documents/2026-11-30/${uuid}`;
    objects.set(`${key}/1.jpg`, "photo");
    await h.db.query("insert into facts (type, source, external_id, date, data) values ('document', 'web', 'd1', '2026-11-30', $1)", [JSON.stringify({ fileKey: key, items: [] })]);
    expect((await get(`/api/files/${key}/1.jpg`, token)).status).toBe(200);
    expect((await get(`/api/files/${key}/1.jpg`, as("bea"))).status).toBe(404);
    expect((await post("/api/receipts", as("bea"), receipt(key))).status).toBe(403);
  });
});

describe("the bank's answer", () => {
  const finish = async (headers: Record<string, string>, user?: string) => {
    const state = await signState("t", { aspsp: "Bank", country: "FI", user });
    const res = await get(`/bank/finish?code=c&state=${encodeURIComponent(state)}`, headers);
    return decodeURIComponent(res.headers.get("location")!);
  };

  it("counts only for the signed-in user who asked for it", async () => {
    expect(await finish({}, bea)).toContain("sign in to tally");
    expect(await finish(as("owner"), bea)).toContain("another account");
    expect(await finish(token, undefined)).toContain("another account"); // no user in it: nobody's, not the first user's
    // The right user gets past the check, to the bank (which these keys can't reach).
    expect(await finish(as("bea"), bea)).not.toMatch(/sign in|another account/);
  });

  it("the page the bank sends you to passes its answer on, and can't be made to say anything else", async () => {
    const res = await get(`/bank/callback?code=c&state="><script>x</script>`, {});
    const html = await res.text();
    expect(html).toContain("0;url=/bank/finish?code=c&amp;state=");
    expect(html).not.toContain("<script>");
  });
});

describe("sign-ins", () => {
  it("a linked sign-in opens its user's data whatever its email says", async () => {
    expect((await post("/admin/logins", token, { login: "auth-second" })).status).toBe(400); // never the first user because someone left it out
    expect((await post("/admin/logins", token, { login: "auth-second", user: OWNER_ID, email: "Second@x.test" })).status).toBe(200);
    expect(await findUser(h.db.root, "second@x.test")).toBe(OWNER_ID); // the first user's other account, also for receipts mailed from it
    expect(((await (await get("/api/me", as("second"))).json()) as any).owner).toBe(true);
    await linkLogin(h.db.root, "auth-zed", bea);
    expect(((await (await get("/api/me", as("zed"))).json()) as any).owner).toBe(false);
  });

  it("is never moved away from a tally that has something in it", async () => {
    await linkLogin(h.db.root, "auth-bea", OWNER_ID); // Bea's was still empty
    await h.db.query("insert into things (type, name) values ('person', 'Robin')");
    await expect(linkLogin(h.db.root, "auth-bea", bea)).rejects.toThrow("already has a tally");
    expect(await userOfLogin(h.db.root, "auth-bea")).toBe(OWNER_ID);
    await expect(linkLogin(h.db.root, " ", bea)).rejects.toThrow("Which sign-in");
  });

  it("no user can read who signs in as whom", async () => {
    await expect(h.db.query("select * from user_logins")).rejects.toThrow(/permission denied/);
  });
});

it("openPostgres needs to know whose tally, once there is more than one person", async () => {
  await updateSchema(h.db.root);
  await expect(openPostgres(h.db.root)).rejects.toThrow("Whose tally?");
  await openPostgres(h.db.root, bea);
}, 30_000);

it("an answer passes on the cookie that makes the session longer, also with nothing new or an error", async () => {
  const etag = (await get("/api/ledger", as("bea"))).headers.get("etag")!;
  vi.stubGlobal("fetch", async () => Response.json({ user: { id: "auth-bea", email: "bea@x.test" } }, { headers: { "set-cookie": "session_token=longer; Max-Age=604800; Path=/" } }));
  const seen = [];
  // Another cookie each time: one that was just asked about is not asked again.
  for (const [i, path] of ["/api/ledger", "/api/ledger", "/api/import/file/none"].entries()) {
    const res = await get(path, { cookie: `session=bea; n=${i}`, ...(i === 1 ? { "if-none-match": etag } : {}) });
    seen.push([res.status, res.headers.getSetCookie()]);
  }
  const cookie = ["session_token=longer; Max-Age=604800; Path=/; HttpOnly; Secure"];
  expect(seen).toEqual([[200, cookie], [304, cookie], [404, cookie]]);
});
