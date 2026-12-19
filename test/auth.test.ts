import { describe, expect, it } from "vitest";
import { TOKEN_COOKIE, clearTokenSessionCookie, crossOriginWrite, hasTokenSession, proxyAuth, sameSecret, tokenSessionCookie, whoIsCalling } from "../src/worker/auth";
import api from "../src/worker/api";

const AUTH = "https://auth.example/neondb/auth";
const env = { API_TOKEN: "tok", NEON_AUTH_URL: AUTH, ALLOWED_EMAILS: "robin@example.com, other@example.com" };
const session = (email: string | null) =>
  (async (url: string) => {
    expect(String(url)).toBe(`${AUTH}/get-session`);
    return Response.json(email ? { user: { id: "u1", email, name: "Robin" }, session: {} } : null);
  }) as unknown as typeof fetch;
const req = (headers: Record<string, string>) => new Request("https://tally.example/api/ledger", { headers });

describe("who is calling", () => {
  it("lets the API token in, and nothing else without sign-in set up", async () => {
    expect(await whoIsCalling(env, req({ Authorization: "Bearer tok" }))).toEqual({ by: "token" });
    expect(await whoIsCalling({ API_TOKEN: "tok" }, req({ cookie: "__Secure-neon-auth.session_token=a" }))).toBeNull();
    expect(await whoIsCalling(env, req({ Authorization: "Bearer nope" }), session(null))).toBeNull();
  });

  it("lets in a signed-in account on the allowed list only", async () => {
    const who = await whoIsCalling(env, req({ cookie: "neon-auth.session_token=s1" }), session("Robin@Example.com"));
    expect(who).toEqual({ by: "session", user: { id: "u1", email: "robin@example.com", name: "Robin" } });
    expect(await whoIsCalling(env, req({ cookie: "neon-auth.session_token=s2" }), session("stranger@example.com"))).toBeNull();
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
    const now = Date.UTC(2026, 11, 19);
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

  it("refuses other Better Auth paths", async () => {
    const res = await proxyAuth(env, new Request("https://tally.example/api/auth/admin/list-users"), "/admin/list-users");
    expect(res.status).toBe(404);
  });
});

describe("authEnabled", () => {
  it("needs both Neon Auth and someone allowed in", async () => {
    const { authEnabled } = await import("../src/worker/auth");
    expect(authEnabled({ API_TOKEN: "t", NEON_AUTH_URL: "https://x/auth" })).toBe(false);
    expect(authEnabled({ API_TOKEN: "t", NEON_AUTH_URL: "https://x/auth", ALLOWED_EMAILS: " " })).toBe(false);
    expect(authEnabled({ API_TOKEN: "t", NEON_AUTH_URL: "https://x/auth", ALLOWED_EMAILS: "a@b.c" })).toBe(true);
  });
});
