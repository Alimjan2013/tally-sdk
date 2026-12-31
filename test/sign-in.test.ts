/** An app that runs its own accounts (createWorker({ signIn })): what the SDK asks of it, and what stays the SDK's own work. */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { testDb } from "./helpers/pglite";

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/core/db/client", async (orig) => ({ ...(await orig<any>()), neonDb: () => h.db.root }));
vi.mock("../src/worker/migrate", async (orig) => ({ ...(await orig<any>()), ensureSchema: async () => {} }));
import { AuthUnavailable, type SignIn } from "../src/auth";
import { createWorker } from "../src/worker/entry";

const LEDGER = { ann: "11111111-1111-4111-8111-111111111111", bob: "22222222-2222-4222-8222-222222222222" } as Record<string, string>;
const MCP_URL = "https://tally.test/mcp";
let handled: string[] = [];
let down = false;
const nameIn = (s: string | null) => /who=(\w+)/.exec(s ?? "")?.[1];
const signIn: SignIn = {
  issuer: "https://tally.test/api/auth",
  async session(req) {
    if (down) throw new AuthUnavailable("The accounts can't be read.");
    const name = nameIn(req.headers.get("cookie"));
    return name ? { user: { id: name, email: `${name}@x.test`, emailVerified: false, name }, ledger: LEDGER[name], renew: ["who=renewed; Path=/"] } : null;
  },
  // "<name>@<address it was made for>": the audience is the app's to check.
  async bearer(token) {
    const [name, aud] = token.split("@");
    return aud === MCP_URL && LEDGER[name!] ? { id: name!, client: "an-app", ledger: LEDGER[name!] } : null;
  },
  async handle(_req, path) {
    handled.push(path);
    return Response.json({ path });
  },
};
const { app } = createWorker({ signIn: () => signIn });
const env = { DATABASE_URL: "postgres://x", API_TOKEN: "t", MCP_URL } as any;
const get = (path: string, headers: Record<string, string> = {}, method = "GET") => app.request(`https://tally.test${path}`, { method, headers }, env);
const mcp = (token: string) =>
  app.request(MCP_URL, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }, env);

beforeAll(async () => void (h.db = await testDb()));
beforeEach(() => void ((handled = []), (down = false)));

it("opens the tally the app names, made on first use, and passes its cookie on", async () => {
  expect(await (await get("/api/auth-config")).json()).toEqual({ signIn: "account" });
  const res = await get("/api/me", { cookie: "who=ann" });
  expect(await res.json()).toMatchObject({ by: "account", email: "ann@x.test", owner: false });
  expect(res.headers.getSetCookie()).toEqual(["who=renewed; Path=/"]);
  await get("/api/me", { cookie: "who=ann" });
  expect(await h.db.root.query("select id::text, name from users where id = any($1::uuid[])", [Object.values(LEDGER)])).toEqual([{ id: LEDGER.ann, name: "ann" }]);
  expect((await get("/api/me")).status).toBe(401);
  // The API token stays the owner's.
  expect(await (await get("/api/me", { authorization: "Bearer t" })).json()).toEqual({ by: "token", owner: true });
});

it("refuses a write from another origin before the app sees it, the consent included", async () => {
  for (const path of ["/sign-in/email", "/oauth2/consent", "/sign-out"]) {
    expect((await get(`/api/auth${path}`, { origin: "https://split.tally.test", cookie: "who=ann" }, "POST")).status, path).toBe(403);
    expect((await get(`/api/auth${path}`, { origin: "https://tally.test" }, "POST")).status, path).toBe(200);
  }
  expect(handled).toEqual(["/sign-in/email", "/oauth2/consent", "/sign-out"]);
});

it("is a 503, not a sign-out, when the app can't tell", async () => {
  down = true;
  expect((await get("/api/me", { cookie: "who=ann" })).status).toBe(503);
});

it("lets an AI app in by the app's own check, to that person's tally", async () => {
  expect(await (await get("/.well-known/oauth-protected-resource/mcp")).json()).toMatchObject({ resource: MCP_URL, authorization_servers: ["https://tally.test/api/auth"] });
  expect((await mcp(`bob@${MCP_URL}`)).status).toBe(200);
  expect((await mcp("bob@https://other.test/mcp")).status).toBe(401);
  expect(await h.db.root.query("select owner_id::text as id from ai_apps where client = 'an-app'")).toEqual([{ id: LEDGER.bob }]);
});
