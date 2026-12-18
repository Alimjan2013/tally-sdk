/**
 * Optional sign-in through Neon Auth (Better Auth), configured by NEON_AUTH_URL.
 *
 * The browser talks to /api/auth/* on tally's own domain; the Worker passes those requests to
 * Neon Auth, so the session cookie belongs to tally's domain (no third-party cookies).
 * Every other API call is let in with either
 *   - a signed-in session whose email is in ALLOWED_EMAILS, or
 *   - the API token (Authorization: Bearer ...), kept for the iPhone Shortcut and scripts.
 * Without NEON_AUTH_URL nothing changes: the API token is the only way in, as before.
 */
import type { Context, Next } from "hono";

export interface AuthEnv {
  API_TOKEN: string;
  /** Neon Auth base URL, e.g. https://ep-….neonauth.….aws.neon.tech/neondb/auth */
  NEON_AUTH_URL?: string;
  /** Who may open tally: comma-separated emails. Required when NEON_AUTH_URL is set. */
  ALLOWED_EMAILS?: string;
}

export interface SessionUser {
  id: string;
  email: string;
  name?: string;
}

const allowed = (env: AuthEnv) =>
  (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

/** Account sign-in is on once Neon Auth is set and someone is allowed in (until then: the API token only). */
export const authEnabled = (env: AuthEnv) => !!env.NEON_AUTH_URL && allowed(env).length > 0;

/**
 * Constant-time compare, so the token can't be guessed byte by byte. Both sides are hashed first (same length,
 * so the length doesn't leak either), then compared with the Workers runtime's crypto.subtle.timingSafeEqual
 * (a plain constant-time loop where that doesn't exist, e.g. Node in tests).
 */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const hash = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean };
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

const SESSION_TTL = 60_000;
const cache = new Map<string, { at: number; user: SessionUser | null }>();

/** The signed-in user for this cookie, asked from Neon Auth (cached for a minute per Worker). */
export async function sessionUser(env: AuthEnv, cookie: string | null, f: typeof fetch = fetch): Promise<SessionUser | null> {
  if (!env.NEON_AUTH_URL || !cookie || !/session/i.test(cookie)) return null;
  const hit = cache.get(cookie);
  if (hit && Date.now() - hit.at < SESSION_TTL) return hit.user;
  const res = await f(`${env.NEON_AUTH_URL.replace(/\/$/, "")}/get-session`, { headers: { cookie } });
  const body: any = res.ok ? await res.json().catch(() => null) : null;
  const u = body?.user;
  const user: SessionUser | null = u?.email ? { id: String(u.id), email: String(u.email).toLowerCase(), name: u.name ?? undefined } : null;
  if (cache.size > 200) cache.clear();
  cache.set(cookie, { at: Date.now(), user });
  return user;
}

export type Who = { by: "token" } | { by: "session"; user: SessionUser } | null;

/** Who is calling: the API token, an allowed signed-in user, or nobody. */
export async function whoIsCalling(env: AuthEnv, req: Request, f?: typeof fetch): Promise<Who> {
  const h = req.headers.get("Authorization") ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (token && env.API_TOKEN && (await sameSecret(token, env.API_TOKEN))) return { by: "token" };
  if (!authEnabled(env)) return null;
  const user = await sessionUser(env, req.headers.get("cookie"), f);
  if (!user) return null;
  return allowed(env).includes(user.email) ? { by: "session", user } : null;
}

/** Hono middleware: 401 unless the API token or an allowed session. */
export const requireAuth = async (c: Context<{ Bindings: AuthEnv }>, next: Next) => {
  const who = await whoIsCalling(c.env, c.req.raw);
  if (!who) return c.json({ error: "Not signed in" }, 401, { "WWW-Authenticate": 'Bearer realm="tally"' });
  c.set("who" as never, who as never);
  return next();
};

/** Better Auth paths the app uses. Anything else under /api/auth is refused. */
const AUTH_PATHS = /^\/(sign-in\/email|sign-in\/social|sign-out|get-session|callback\/[a-z]+|forget-password|reset-password|request-password-reset|ok)$/;

/**
 * Pass /api/auth/<path> to Neon Auth. Cookies come back without a Domain, so they stay on
 * tally's own host. Origin is passed on, so Neon Auth's trusted-origins check still applies.
 */
export async function proxyAuth(env: AuthEnv, req: Request, path: string, f: typeof fetch = fetch): Promise<Response> {
  if (!env.NEON_AUTH_URL) return Response.json({ error: "Sign-in is not set up (no NEON_AUTH_URL)." }, { status: 404 });
  if (!AUTH_PATHS.test(path)) return Response.json({ error: "not found" }, { status: 404 });
  const incoming = new URL(req.url);
  const target = new URL(env.NEON_AUTH_URL.replace(/\/$/, "") + path);
  target.search = incoming.search;
  const headers = new Headers();
  for (const k of ["content-type", "cookie", "origin", "user-agent", "accept"]) {
    const v = req.headers.get(k);
    if (v) headers.set(k, v);
  }
  const res = await f(target, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
    redirect: "manual",
  });
  const out = new Headers();
  for (const [k, v] of res.headers) {
    const key = k.toLowerCase();
    if (key === "set-cookie" || key === "content-length" || key === "content-encoding" || key.startsWith("access-control-")) continue;
    out.append(k, v);
  }
  for (const c of getSetCookies(res.headers)) out.append("set-cookie", c.replace(/;\s*domain=[^;]*/i, ""));
  if (path === "/sign-out") cache.clear();
  return new Response(res.body, { status: res.status, headers: out });
}

function getSetCookies(h: Headers): string[] {
  const any = h as any;
  if (typeof any.getSetCookie === "function") return any.getSetCookie();
  const v = h.get("set-cookie");
  return v ? v.split(/,(?=\s*[^;,\s]+=)/) : [];
}
