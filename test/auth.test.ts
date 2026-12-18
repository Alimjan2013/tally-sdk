import { describe, expect, it } from "vitest";
import { proxyAuth, sameSecret, whoIsCalling } from "../src/worker/auth";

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

describe("auth proxy", () => {
  it("passes sign-in to Neon Auth and keeps the cookie on tally's domain", async () => {
    let seen: Request | null = null;
    const f = (async (url: URL, init: RequestInit) => {
      seen = new Request(url, init);
      const h = new Headers({ "content-type": "application/json" });
      h.append("set-cookie", "neon-auth.session_token=abc; Domain=auth.example; Path=/; HttpOnly; Secure; SameSite=Lax");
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
    expect(res.headers.get("set-cookie")).toBe("neon-auth.session_token=abc; Path=/; HttpOnly; Secure; SameSite=Lax");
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
