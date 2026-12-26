import { describe, expect, it } from "vitest";
import { AuthUnavailable, TOKEN_COOKIE, clearTokenSessionCookie, crossOriginWrite, hasTokenSession, proxyAuth, sameSecret, tokenSession, tokenSessionCookie, whoIsCalling } from "../src/auth";
import { PGlite } from "@electric-sql/pglite";
import { createTally } from "../src/index";
import { openPostgres, pgliteDb, userForLogin } from "../src/postgres";
import api from "../src/worker/api";

const AUTH = "https://auth.example/neondb/auth";
const env = { API_TOKEN: "tok", NEON_AUTH_URL: AUTH };
const session = (email: string | null) =>
  (async (url: string) => {
    expect(String(url)).toBe(`${AUTH}/get-session`);
    return Response.json(email ? { user: { id: "u1", email, emailVerified: false, name: "Robin" }, session: {} } : null);
  }) as unknown as typeof fetch;
const req = (headers: Record<string, string>) => new Request("https://tally.example/api/ledger", { headers });

describe("who is calling", () => {
  it("lets the API token in, and nothing else without sign-in set up", async () => {
    expect(await whoIsCalling(env, req({ Authorization: "Bearer tok" }))).toEqual({ by: "token" });
    expect(await whoIsCalling({ API_TOKEN: "tok" }, req({ cookie: "__Secure-neon-auth.session_token=a" }))).toBeNull();
    expect(await whoIsCalling(env, req({ Authorization: "Bearer nope" }), session(null))).toBeNull();
  });

  it("lets in anyone with an account, and says whether their email is proved", async () => {
    const who = await whoIsCalling(env, req({ cookie: "neon-auth.session_token=s1" }), session("Robin@Example.com"));
    expect(who).toEqual({ by: "session", user: { id: "u1", email: "robin@example.com", emailVerified: false, name: "Robin" } });
    expect(await whoIsCalling(env, req({ cookie: "neon-auth.session_token=s2" }), session(null))).toBeNull();
  });

  it("passes on the cookie that makes a session longer, and no other", async () => {
    const f = (async () => {
      const res = Response.json({ user: { id: "u1", email: "robin@example.com" } });
      res.headers.append("set-cookie", "__Secure-neon-auth.session_token=s4; Max-Age=604800; Domain=auth.example; Path=/; SameSite=Lax");
      res.headers.append("set-cookie", "__Secure-neon-auth.session_data=x; Max-Age=300; Path=/");
      return res;
    }) as unknown as typeof fetch;
    const again = req({ cookie: "__Secure-neon-auth.session_token=s4" });
    expect(await whoIsCalling(env, again, f)).toMatchObject({ renew: ["__Secure-neon-auth.session_token=s4; Max-Age=604800; Path=/; SameSite=Lax; HttpOnly; Secure"] });
    expect(await whoIsCalling(env, again, f)).not.toHaveProperty("renew"); // known for a minute: not asked again
  });

  it("doesn't take an answer that failed for a no, nor keeps it", async () => {
    const cookie = { cookie: "neon-auth.session_token=s3" };
    for (const status of [503, 429]) await expect(whoIsCalling(env, req(cookie), (async () => new Response("busy", { status })) as typeof fetch)).rejects.toBeInstanceOf(AuthUnavailable);
    await expect(whoIsCalling(env, req(cookie), (async () => { throw new TypeError("no network"); }) as typeof fetch)).rejects.toMatchObject({ status: 503 });
    expect(await whoIsCalling(env, req(cookie), session("robin@example.com"))).toMatchObject({ by: "session" });
  });

  it("compares secrets fully", async () => {
    expect(await sameSecret("abc", "abc")).toBe(true);
    expect(await sameSecret("abc", "abd")).toBe(false);
    expect(await sameSecret("abc", "abcd")).toBe(false);
  });
});

describe("token session (the API token swapped for an HttpOnly cookie)", () => {
  const cookieOf = (setCookie: string) => setCookie.split(";")[0]!;
  const at = (cookie: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    new Request("https://tally.example/api/ledger", { ...init, headers: { cookie, ...init.headers } });

  it("is HttpOnly, Secure, host-only and doesn't contain the token", async () => {
    const c = await tokenSessionCookie(env);
    expect(c).toMatch(new RegExp(`^${TOKEN_COOKIE}=`));
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(c).toContain(flag);
    expect(c).not.toMatch(/domain=/i);
    expect(c).not.toContain("tok;");
    expect(clearTokenSessionCookie).toContain("Max-Age=0");
  });

  it("lets the owner in until it runs out or the API token changes", async () => {
    // The real day: whoIsCalling reads the clock itself.
    const now = Date.now();
    const cookie = cookieOf(await tokenSessionCookie(env, now));
    expect(await whoIsCalling({ API_TOKEN: "tok" }, at(cookie))).toEqual({ by: "token" });
    expect(await hasTokenSession(env, at(cookie), now + 29 * 86400_000)).toBe(true);
    expect(await hasTokenSession(env, at(cookie), now + 31 * 86400_000)).toBe(false);
    expect(await hasTokenSession({ API_TOKEN: "new" }, at(cookie), now)).toBe(false);
    const [exp, sig] = cookie.split("=")[1]!.split(".");
    expect(await hasTokenSession(env, at(`${TOKEN_COOKIE}=${Number(exp) + 999}.${sig}`), now)).toBe(false);
    expect(await hasTokenSession(env, at(`${TOKEN_COOKIE}=garbage`), now)).toBe(false);
  });

  it("never lets a cookie carry a write from another origin, a sibling subdomain included", async () => {
    const cookie = cookieOf(await tokenSessionCookie(env));
    const post = (headers: Record<string, string>) => at(cookie, { method: "POST", headers });
    expect(await whoIsCalling(env, post({ origin: "https://tally.example" }))).toEqual({ by: "token" });
    expect(await whoIsCalling(env, post({ origin: "https://split.tally.example" }))).toBeNull();
    expect(await whoIsCalling(env, post({ "sec-fetch-site": "same-site" }))).toBeNull();
    expect(await whoIsCalling(env, at(cookie, { headers: { origin: "https://evil.example" } }))).toEqual({ by: "token" }); // a read: CORS keeps the answer from the other page
    // The header token is not a cookie: a script that has it may call from anywhere.
    expect(await whoIsCalling(env, new Request("https://tally.example/api/x", { method: "POST", headers: { Authorization: "Bearer tok", origin: "https://elsewhere.example" } }))).toEqual({ by: "token" });
    // Account sessions get the same rule.
    expect(await whoIsCalling(env, at("neon-auth.session_token=s1", { method: "DELETE", headers: { origin: "https://split.tally.example" } }), session("robin@example.com"))).toBeNull();
    expect(crossOriginWrite(new Request("https://tally.example/api/x", { method: "POST" }))).toBe(false);
  });

  it("POST /api/session swaps the right token for the cookie; DELETE ends it", async () => {
    const call = (method: string, body?: unknown, origin = "https://tally.example") =>
      api.request("https://tally.example/session", { method, headers: { origin, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }, env);
    expect((await call("POST", { token: "nope" })).status).toBe(401);
    expect((await call("POST", {})).status).toBe(401);
    expect((await call("POST", { token: "tok" }, "https://split.tally.example")).status).toBe(403);
    const ok = await call("POST", { token: "tok" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain(`${TOKEN_COOKIE}=`);
    expect(JSON.stringify(await ok.json())).not.toContain("tok\"");
    expect((await call("DELETE")).headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

describe("auth proxy", () => {
  it("passes sign-in to Neon Auth and keeps the cookie on tally's domain", async () => {
    let seen: Request | null = null;
    const f = (async (url: URL, init: RequestInit) => {
      seen = new Request(url, init);
      const h = new Headers({ "content-type": "application/json" });
      h.append("set-cookie", "neon-auth.session_token=abc; Domain=auth.example; Path=/; HttpOnly; Secure; SameSite=Lax");
      h.append("set-cookie", "neon-auth.session_data=x; Path=/; SameSite=Lax");
      return new Response('{"ok":true}', { status: 200, headers: h });
    }) as unknown as typeof fetch;
    const res = await proxyAuth(
      env,
      new Request("https://tally.example/api/auth/sign-in/email", { method: "POST", headers: { origin: "https://tally.example", "content-type": "application/json" }, body: '{"email":"a","password":"b"}' }),
      "/sign-in/email",
      f,
    );
    expect(seen!.url).toBe(`${AUTH}/sign-in/email`);
    expect(seen!.headers.get("origin")).toBe("https://tally.example");
    expect(await seen!.text()).toContain('"email"');
    expect(res.headers.getSetCookie()).toEqual([
      "neon-auth.session_token=abc; Path=/; HttpOnly; Secure; SameSite=Lax",
      "neon-auth.session_data=x; Path=/; SameSite=Lax; HttpOnly; Secure", // page scripts never read a sign-in cookie
    ]);
  });

  it("passes a yes to an app on, but only from this app's own page", async () => {
    let sent = 0;
    const f = (async () => (sent++, Response.json({ redirect: true, url: "https://ai.example/callback?code=1" }))) as unknown as typeof fetch;
    const from = (origin: string) => proxyAuth(env, new Request("https://tally.example/api/auth/oauth2/consent", { method: "POST", headers: { origin, "content-type": "application/json" }, body: '{"accept":true}' }), "/oauth2/consent", f);
    expect((await from("https://other.example")).status).toBe(403);
    expect(sent).toBe(0);
    expect(await (await from("https://tally.example")).json()).toMatchObject({ url: "https://ai.example/callback?code=1" });
    expect((await proxyAuth(env, new Request("https://tally.example/api/auth/oauth2/token"), "/oauth2/token", f)).status).toBe(404);
  });

  it("refuses other Better Auth paths", async () => {
    const res = await proxyAuth(env, new Request("https://tally.example/api/auth/admin/list-users"), "/admin/list-users");
    expect(res.status).toBe(404);
  });
});

describe("authEnabled", () => {
  it("is on once Neon Auth is set", async () => {
    const { authEnabled } = await import("../src/auth");
    expect(authEnabled({ API_TOKEN: "t" })).toBe(false);
    expect(authEnabled({ API_TOKEN: "t", NEON_AUTH_URL: "https://x/auth" })).toBe(true);
  });
});

describe("in another framework", () => {
  const cookie = "neon-auth.session_token=other";
  // What a server behind a proxy sees: its own address, while the page is on the public one.
  const write = (origin: string) => ({ method: "POST", url: "http://localhost:3000/pay", headers: new Headers({ cookie, origin }) });

  it("PUBLIC_ORIGIN says where people open the app, when the request doesn't", async () => {
    const f = session("robin@example.com");
    const there = { ...env, PUBLIC_ORIGIN: "https://money.example/" };
    expect(await whoIsCalling(env, write("https://money.example"), f)).toBeNull();
    expect(await whoIsCalling(there, write("https://money.example"), f)).toMatchObject({ by: "session" });
    expect(await whoIsCalling(there, write("https://evil.example"), f)).toBeNull();
    expect(await whoIsCalling(there, write("http://localhost:3000"), f)).toBeNull();
  });

  it("a PUBLIC_ORIGIN that isn't one lets nobody in, and a page without an origin never writes", async () => {
    const f = session("robin@example.com");
    for (const PUBLIC_ORIGIN of ["localhost:3000", "money.example:8443", "money.example", "file:///x"])
      for (const origin of ["null", "https://money.example"]) await expect(whoIsCalling({ ...env, PUBLIC_ORIGIN }, write(origin), f)).rejects.toThrow("PUBLIC_ORIGIN");
    expect(await whoIsCalling(env, write("null"), f)).toBeNull();
    expect(await whoIsCalling({ ...env, PUBLIC_ORIGIN: "https://money.example" }, write("null"), f)).toBeNull();
  });

  it("works without an API token: only accounts get in", async () => {
    const accounts = { NEON_AUTH_URL: AUTH };
    expect(await whoIsCalling(accounts, req({ Authorization: "Bearer " }), session(null))).toBeNull();
    expect(await whoIsCalling(accounts, req({ Authorization: "Bearer undefined" }), session(null))).toBeNull();
    const give = (token: string) => tokenSession(accounts, new Request("https://tally.example/session", { method: "POST", body: JSON.stringify({ token }) }));
    for (const t of ["", "undefined"]) expect((await give(t)).status).toBe(401);
  });

  it("another provider only needs the account: whose tally is it, open that store", async () => {
    const db = pgliteDb(new PGlite());
    const owner = createTally({ store: await openPostgres(db) });
    await owner.tell({ accounts: [{ name: "Main" }] });
    const id = await userForLogin(db, { id: "google-1", name: "Liisa" });
    expect(await userForLogin(db, { id: "google-1", email: "new@example.com" })).toBe(id);
    const hers = createTally({ store: await openPostgres(db, id) });
    expect(await hers.accounts.list()).toEqual([]);
    await hers.tell({ accounts: [{ name: "Hers" }] });
    expect((await owner.accounts.list()).map((a) => a.name)).toEqual(["Main"]);
  }, 30_000);
});
