/**
 * Optional sign-in through Neon Auth (Better Auth), configured by NEON_AUTH_URL.
 *
 * The browser talks to /api/auth/* on tally's own domain; the Worker passes those requests to
 * Neon Auth, so the session cookie belongs to tally's domain (no third-party cookies).
 * Every other API call is let in with either
 *   - a signed-in session whose email is in ALLOWED_EMAILS, or
 *   - the API token (Authorization: Bearer ...), kept for the iPhone Shortcut and scripts, or
 *   - a token session: a browser that gave the API token once to POST /api/session gets an HttpOnly cookie
 *     instead, so the token itself never sits where page scripts can read it.
 * Without NEON_AUTH_URL the API token (header or token session) is the only way in.
 *
 * Cookies alone never let in a write from another origin (see crossOrigin): a sibling subdomain counts as the
 * same "site" for SameSite, so SameSite by itself doesn't stop it.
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

/** The token session's cookie. __Host-: only this exact host, Secure, Path=/ (a subdomain can't set or read it). */
export const TOKEN_COOKIE = "__Host-tally-session";
/** How long a token session lasts before the API token has to be given again. */
export const TOKEN_SESSION_DAYS = 30;

const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sign(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`tally-session:${msg}`)));
}

/**
 * Set-Cookie for a token session: "<expiry>.<HMAC of the expiry, keyed by the API token>". Nothing is stored, and the
 * token can't be read back from it. Changing API_TOKEN ends every token session at once.
 */
export async function tokenSessionCookie(env: Pick<AuthEnv, "API_TOKEN">, now = Date.now()): Promise<string> {
  const exp = String(Math.floor(now / 1000) + TOKEN_SESSION_DAYS * 86400);
  const value = `${exp}.${await sign(env.API_TOKEN, exp)}`;
  return `${TOKEN_COOKIE}=${value}; Path=/; Max-Age=${TOKEN_SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Strict`;
}
/** Set-Cookie that ends a token session. */
export const clearTokenSessionCookie = `${TOKEN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

function cookieValue(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** True when the request carries a token session that this API token signed and that hasn't run out. */
export async function hasTokenSession(env: Pick<AuthEnv, "API_TOKEN">, req: Request, now = Date.now()): Promise<boolean> {
  const v = env.API_TOKEN ? cookieValue(req.headers.get("cookie"), TOKEN_COOKIE) : null;
  const m = v && /^(\d{1,12})\.([\w-]{20,})$/.exec(v);
  if (!m || Number(m[1]) * 1000 <= now) return false;
  return sameSecret(m[2]!, await sign(env.API_TOKEN, m[1]!));
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
/**
 * A write sent by a page on another origin (a sibling subdomain included). Browsers send Origin on every
 * cross-origin and every POST/PUT/PATCH/DELETE request; Sec-Fetch-Site is the fallback. A request with
 * neither isn't from a browser page, so it has no browser cookies to abuse.
 */
export function crossOriginWrite(req: Request): boolean {
  if (SAFE.has(req.method)) return false;
  const origin = req.headers.get("origin");
  if (origin) return origin !== new URL(req.url).origin;
  const site = req.headers.get("sec-fetch-site");
  return !!site && site !== "same-origin" && site !== "none";
}

/** Who is calling: the API token (header or token session), an allowed signed-in user, or nobody. */
export async function whoIsCalling(env: AuthEnv, req: Request, f?: typeof fetch): Promise<Who> {
  const h = req.headers.get("Authorization") ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (token && env.API_TOKEN && (await sameSecret(token, env.API_TOKEN))) return { by: "token" };
  // Everything below is a cookie, which the browser adds on its own: never for another origin's writes.
  if (crossOriginWrite(req)) return null;
  if (await hasTokenSession(env, req)) return { by: "token" };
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
  for (const c of getSetCookies(res.headers)) out.append("set-cookie", hardenCookie(c));
  if (path === "/sign-out") cache.clear();
  return new Response(res.body, { status: res.status, headers: out });
}

/** A Neon Auth cookie as tally's own: no Domain (this host only), and never readable by page scripts or sent over http. */
function hardenCookie(c: string): string {
  let out = c.replace(/;\s*domain=[^;]*/i, "");
  if (!/;\s*httponly/i.test(out)) out += "; HttpOnly";
  if (!/;\s*secure/i.test(out)) out += "; Secure";
  return out;
}

function getSetCookies(h: Headers): string[] {
  const any = h as any;
  if (typeof any.getSetCookie === "function") return any.getSetCookie();
  const v = h.get("set-cookie");
  return v ? v.split(/,(?=\s*[^;,\s]+=)/) : [];
}
