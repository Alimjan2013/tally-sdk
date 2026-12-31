/**
 * @is-ali/tally-sdk/auth: optional sign-in for an app built on the SDK. It only needs the web's own Request, Response,
 * fetch and crypto, so it runs in any framework (Hono, Next.js, plain Bun) and never touches your data. The server's
 * front (../server) uses this same file. It says who someone is; which ledger that opens is your app's to say: keep it
 * with the account in your own database, or work it out from the account's id with ledgerIdFor.
 *
 * Account sign-in goes through Neon Auth (Better Auth), configured by NEON_AUTH_URL. The browser talks to your own
 * domain and `proxyAuth` passes those requests on, so the session cookie belongs to your domain (no third-party
 * cookies). `whoIsCalling` then lets a request in with either
 *   - a signed-in account (anyone who has one: each opens only their own tally), or
 *   - the API token (Authorization: Bearer ...), for scripts and phone shortcuts, or
 *   - a token session: a browser that gave the API token once gets an HttpOnly cookie instead (tokenSession),
 *     so the token itself never sits where page scripts can read it.
 * Without NEON_AUTH_URL the API token (header or token session) is the only way in.
 *
 * Running your own accounts instead (Better Auth in your app, say)? Give `signIn` (see SignIn) and Neon Auth isn't used.
 *
 * Cookies alone never let in a write from another origin (see crossOriginWrite): a sibling subdomain counts as the
 * same "site" for SameSite, so SameSite by itself doesn't stop it.
 */
/**
 * Who runs the accounts, when it isn't Neon Auth: your own sign-in, in the same app. Pass it to createFront, or put it
 * in the `env` you give whoIsCalling. The API token, token sessions and the check for writes from other origins stay
 * the SDK's work and come first. Throw `AuthUnavailable` where you can't tell who someone is: they get a 503 and stay
 * signed in. Null means nobody.
 */
export interface SignIn {
  /** The account signed in with this request's cookies. */
  session(req: Caller): Promise<Session | null>;
  /**
   * The account and the app an AI's bearer token speaks for (MCP). Check here that the token was made for this MCP
   * address, not only that it is yours: a token for something else gets null.
   */
  bearer?(token: string): Promise<{ id: string; client: string; ledger?: string } | null>;
  /** The OAuth server an AI app is sent to. Without it (and `bearer`) only the API token opens /mcp. */
  issuer?: string;
  /** Answers /api/auth/*; `path` is what comes after it ("/sign-in/email"). A write from another origin never gets here. */
  handle?(req: Request, path: string): Promise<Response>;
}

export interface Session {
  user: SessionUser;
  /**
   * The ledger this account opens: a lower-case uuid, made on first use. Take it from your own database, or from the
   * account's id with ledgerIdFor; never from something the caller can set, such as an email nobody checked. The
   * server's front lets an account without one in nowhere.
   */
  ledger?: string;
  /** Set-Cookie values to put on the answer. */
  renew?: string[];
}

export interface AuthEnv {
  /** Bearer token for scripts. Leave it out and only accounts get in. */
  API_TOKEN?: string;
  /** Neon Auth base URL, e.g. https://ep-….neonauth.….aws.neon.tech/neondb/auth */
  NEON_AUTH_URL?: string;
  /**
   * The address people open, e.g. https://money.example. Set it when the server sees another one in `req.url`
   * (behind a proxy, or Next.js), or their own writes look like another site's. Default: the request's own origin.
   */
  PUBLIC_ORIGIN?: string;
  /** Your own accounts, in place of Neon Auth. */
  signIn?: SignIn;
}

/** What is read from a request: a Request, or these three put together where a framework only hands you the headers. */
export type Caller = Pick<Request, "method" | "url" | "headers">;

export interface SessionUser {
  /** The account's id: what decides whose data it opens. */
  id: string;
  /** Only to show, unless emailVerified: anyone can sign up with an address that isn't theirs. */
  email: string;
  emailVerified: boolean;
  name?: string;
}

/** Account sign-in is on once Neon Auth or your own `signIn` is set (until then: the API token only). */
export const authEnabled = (env: AuthEnv) => !!signInOf(env);

/** The accounts of this app: its own, or Neon Auth's, or none. */
export const signInOf = (env: AuthEnv): SignIn | null => env.signIn ?? (env.NEON_AUTH_URL ? neonAuth(env) : null);

/** Neon Auth as a SignIn: what you get with NEON_AUTH_URL. It names no ledger: wrap `session` to add yours. */
export function neonAuth(env: AuthEnv, f: typeof fetch = fetch): SignIn {
  return {
    issuer: env.NEON_AUTH_URL?.replace(/\/$/, ""),
    async session(req) {
      const { user, renew } = await askSession(env, req.headers.get("cookie"), f);
      return user && { user, renew };
    },
    handle: (req, path) => proxyAuth(env, req, path, f),
  };
}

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

/**
 * A ledger id worked out from an account's id: always the same one, so there is no list to keep. `app` is a word of your
 * own: two apps with the same accounts get ledgers of their own.
 */
export async function ledgerIdFor(app: string, account: string): Promise<string> {
  if (!account.trim()) throw new Error("ledgerIdFor needs the account's id.");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${app}:${account}`))).slice(0, 16);
  // Marked as a name-based uuid (RFC 9562, version 8).
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

const SESSION_TTL = 60_000;
const cache = new Map<string, { at: number; user: SessionUser | null }>();

/** Neon Auth didn't say who this is: busy, down or out of reach. Answer 503, not 401: the person may well be signed in. */
export class AuthUnavailable extends Error {
  readonly status = 503;
}

/** The signed-in user for this cookie, asked from Neon Auth (cached for a minute per Worker). Throws `AuthUnavailable` without an answer. */
export async function sessionUser(env: AuthEnv, cookie: string | null, f: typeof fetch = fetch): Promise<SessionUser | null> {
  return (await askSession(env, cookie, f)).user;
}

/** The same, with the cookie that renews the sign-in: Neon Auth sends it about once a day, with the answer that made the session longer. */
async function askSession(env: AuthEnv, cookie: string | null, f: typeof fetch): Promise<{ user: SessionUser | null; renew: string[] }> {
  if (!env.NEON_AUTH_URL || !cookie || !/session/i.test(cookie)) return { user: null, renew: [] };
  const hit = cache.get(cookie);
  if (hit && Date.now() - hit.at < SESSION_TTL) return { user: hit.user, renew: [] };
  const res = await f(`${env.NEON_AUTH_URL.replace(/\/$/, "")}/get-session`, { headers: { cookie } }).catch((e) => {
    throw new AuthUnavailable(`Sign-in can't be reached: ${(e as Error).message}`);
  });
  if (res.status >= 500 || res.status === 429 || res.status === 408) throw new AuthUnavailable(`Sign-in can't be checked now (${res.status}). Try again in a moment.`);
  const body: any = res.ok ? await res.json().catch(() => null) : null;
  const u = body?.user;
  const user: SessionUser | null = u?.id && u.email ? { id: String(u.id), email: String(u.email).toLowerCase(), emailVerified: u.emailVerified === true, name: u.name ?? undefined } : null;
  if (cache.size > 200) cache.clear();
  cache.set(cookie, { at: Date.now(), user });
  return { user, renew: user ? res.headers.getSetCookie().filter((c) => /^[^=]*session_token=/.test(c)).map(hardenCookie) : [] };
}

/**
 * `renew`: Set-Cookie values to put on your answer, when there are any. Without them the browser's cookie keeps its
 * first end date, and people have to sign in again every week however often they open the app.
 */
export type Who = { by: "token" } | ({ by: "session" } & Session) | null;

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
export async function tokenSessionCookie(env: { API_TOKEN: string }, now = Date.now()): Promise<string> {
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
export async function hasTokenSession(env: Pick<AuthEnv, "API_TOKEN">, req: Caller, now = Date.now()): Promise<boolean> {
  const v = env.API_TOKEN ? cookieValue(req.headers.get("cookie"), TOKEN_COOKIE) : null;
  const m = v && /^(\d{1,12})\.([\w-]{20,})$/.exec(v);
  if (!m || Number(m[1]) * 1000 <= now) return false;
  return sameSecret(m[2]!, await sign(env.API_TOKEN!, m[1]!));
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
/** The origin people open the app at. A setting that isn't one stops everything, rather than match something odd. */
function ownOrigin(req: Caller, env: Pick<AuthEnv, "PUBLIC_ORIGIN">): string {
  if (!env.PUBLIC_ORIGIN) return new URL(req.url).origin;
  if (!/^https?:\/\/[^/]/i.test(env.PUBLIC_ORIGIN)) throw new Error(`PUBLIC_ORIGIN must start with https:// (or http://), not "${env.PUBLIC_ORIGIN}".`);
  return new URL(env.PUBLIC_ORIGIN).origin;
}

/**
 * A write sent by a page on another origin (a sibling subdomain included). Browsers send Origin on every
 * cross-origin and every POST/PUT/PATCH/DELETE request; Sec-Fetch-Site is the fallback. A request with
 * neither isn't from a browser page, so it has no browser cookies to abuse. `PUBLIC_ORIGIN` says which origin is
 * yours when `req.url` doesn't.
 */
export function crossOriginWrite(req: Caller, env: Pick<AuthEnv, "PUBLIC_ORIGIN"> = {}): boolean {
  if (SAFE.has(req.method)) return false;
  const origin = req.headers.get("origin");
  // "null" is a page with no origin of its own, such as a sandboxed frame on any site.
  if (origin) return origin !== ownOrigin(req, env) || origin === "null";
  const site = req.headers.get("sec-fetch-site");
  return !!site && site !== "same-origin" && site !== "none";
}

/**
 * Your token sign-in route. POST {token} swaps the API token for an HttpOnly cookie, so a browser never keeps the
 * token where page scripts could read it; DELETE ends it. Scripts keep sending the header.
 */
export async function tokenSession(env: AuthEnv, req: Request): Promise<Response> {
  if (req.method === "DELETE") return Response.json({ ok: true }, { headers: { "Set-Cookie": clearTokenSessionCookie } });
  if (req.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
  if (crossOriginWrite(req, env)) return Response.json({ error: "Wrong origin" }, { status: 403 });
  const body: any = await req.json().catch(() => ({}));
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (!token || !env.API_TOKEN || !(await sameSecret(token, env.API_TOKEN))) return Response.json({ error: "Wrong token" }, { status: 401 });
  return Response.json({ ok: true }, { headers: { "Set-Cookie": await tokenSessionCookie({ API_TOKEN: env.API_TOKEN }), "Cache-Control": "no-store" } });
}

/** Who is calling: the API token (header or token session), a signed-in account, or nobody. Throws `AuthUnavailable` when that can't be checked now. */
export async function whoIsCalling(env: AuthEnv, req: Caller, f: typeof fetch = fetch): Promise<Who> {
  const h = req.headers.get("Authorization") ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (token && env.API_TOKEN && (await sameSecret(token, env.API_TOKEN))) return { by: "token" };
  // Everything below is a cookie, which the browser adds on its own: never for another origin's writes.
  if (crossOriginWrite(req, env)) return null;
  if (await hasTokenSession(env, req)) return { by: "token" };
  const signedIn = await (env.signIn ?? neonAuth(env, f)).session(req);
  if (!signedIn) return null;
  const { user, ledger, renew } = signedIn;
  return { by: "session", user, ...(ledger && { ledger }), ...(renew?.length && { renew }) };
}

/** Your auth route: hands <route>/<path> to whoever runs the accounts. A write from another origin is refused first, whatever the path. */
export async function answerAuth(env: AuthEnv, req: Request, path: string): Promise<Response> {
  const signIn = signInOf(env);
  if (!signIn?.handle) return Response.json({ error: "Sign-in is not set up (no NEON_AUTH_URL)." }, { status: 404 });
  if (crossOriginWrite(req, env)) return Response.json({ error: "Wrong origin" }, { status: 403 });
  return signIn.handle(req, path);
}

/** Better Auth paths a sign-in page uses. Anything else is refused, signing up included: accounts are made in Neon Auth. */
const AUTH_PATHS = /^\/(sign-in\/email|sign-in\/social|sign-out|get-session|callback\/[a-z]+|forget-password|reset-password|request-password-reset|ok)$/;
/** What your pages for an app that asks to be let in (OAuth, an AI over MCP) call: go on after signing in, name the app, answer it. */
const CONSENT_PATHS = /^\/oauth2\/(continue|consent|public-client)$/;

/**
 * Pass <your auth route>/<path> to Neon Auth; `path` starts with a slash ("/sign-in/email"). Cookies come back
 * without a Domain, so they stay on your own host. Origin is passed on, so Neon Auth's trusted-origins check still applies.
 */
export async function proxyAuth(env: AuthEnv, req: Request, path: string, f: typeof fetch = fetch): Promise<Response> {
  if (!env.NEON_AUTH_URL) return Response.json({ error: "Sign-in is not set up (no NEON_AUTH_URL)." }, { status: 404 });
  const consent = CONSENT_PATHS.test(path);
  if (!consent && !AUTH_PATHS.test(path)) return Response.json({ error: "not found" }, { status: 404 });
  // Neon Auth trusts every app of the project; only a page of this one may say yes for the person signed in here.
  if (consent && crossOriginWrite(req, env)) return Response.json({ error: "Wrong origin" }, { status: 403 });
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
  for (const c of res.headers.getSetCookie()) out.append("set-cookie", hardenCookie(c));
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
