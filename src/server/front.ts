/**
 * The public address of a tally: finds out who is calling and passes the request on to their ledger, or to the shared
 * event a link is for. It holds no money and no database, and says who it was in a header it takes off everything that
 * comes in (context.ts), so a ledger never has to check that again.
 */
import { Hono, type Context } from "hono";
import { answerAuth, AuthUnavailable, sameSecret, tokenSession, whoIsCalling, type AuthEnv, type SignIn } from "../auth";
import { plain } from "../core/email";
import { idOfToken } from "../core/tokens";
import { SOURCES } from "../sources/index";
import { OWN_TOKEN } from "../sqlite/ai-apps";
import { as, type Caller } from "./context";
import { DEMO, type Host, type Settings } from "./platform";
import { backFromBank } from "./routes/bank";
import { logoRoutes } from "./routes/logo";
import { NO_LINK } from "./routes/share";
import { NO_UPLOAD } from "./routes/upload";

export interface FrontOptions {
  host: Host;
  settings: Settings;
  /** Whose accounts these are and which ledger each opens (../auth). Without it the API token is the only way in. */
  signIn?: SignIn;
  /** The ledger the API token opens: yours, who runs this. Without it the token opens none. */
  owner?: string;
  /** For receipts by email: the ledger of the person who mails from this address, by an address they proved is theirs. */
  ledgerOfSender?(address: string): Promise<string | null>;
  /** Share links from before 1.0 don't say which event they open. If you have some, answer it here; asked only for a link without an id. */
  eventOfLink?(token: string): Promise<string | null>;
  /** How often one person's AIs may call, e.g. Cloudflare's rate limiting binding: false is once too often. */
  mayCall?(who: string): Promise<boolean>;
}

export type Mailed = { reply: string } | { forward: true };

export interface Front {
  fetch(req: Request): Promise<Response>;
  /** An email to the receipt address: from someone it knows, it is read, saved and linked, and `reply` (MIME) says what happened. Else it is for you to pass on or refuse. */
  mail(message: { from: string; to: string; raw: ArrayBuffer }): Promise<Mailed>;
  /** Once a day, with every ledger there is: one whose alarm got lost starts again. Returns the ones that didn't answer. */
  watch(ids: string[]): Promise<{ failed: string[] }>;
}

export function createFront({ host, settings, signIn, owner, ledgerOfSender, eventOfLink, mayCall }: FrontOptions): Front {
  const authEnv: AuthEnv = { API_TOKEN: settings.API_TOKEN, PUBLIC_ORIGIN: settings.PUBLIC_ORIGIN, signIn };
  const app = new Hono();

  const health = (c: Context) => c.json({ ok: true, service: "tally", banks: SOURCES.map((x) => x.id) });
  app.get("/", health);
  app.get("/health", health);

  // ---------- signing in ----------

  /** How the app should ask you to sign in: an account or the API token. */
  app.get("/api/auth-config", (c) => c.json({ signIn: signIn ? "account" : "token" }));
  /** Sign in, sign out and the session: whoever runs the accounts. A write from another origin never gets there. */
  app.all("/api/auth/*", (c) => answerAuth(authEnv, c.req.raw, c.req.path.replace(/^\/api\/auth/, "")));
  /** POST {token} swaps the API token for a cookie, DELETE ends it. */
  app.on(["POST", "DELETE"], "/api/session", (c) => tokenSession(authEnv, c.req.raw));
  /** Shop logos for <img> tags, which can't send a token (known shops only). */
  app.route("/api", logoRoutes);

  // ---------- links ----------

  const shareOrigins = (settings.SHARE_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  /** The no-login page of a shared event (routes/share.ts), often on a host of its own. */
  app.all("/share/*", (c) => shared(c));
  app.all("/share", (c) => shared(c));
  async function shared(c: Context): Promise<Response> {
    const origin = c.req.header("origin");
    const ok = !!origin && shareOrigins.includes(origin);
    const headers: Record<string, string> = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...(ok ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}) };
    if (c.req.method === "OPTIONS")
      return new Response(null, {
        status: ok ? 204 : 403,
        headers: { ...headers, ...(ok ? { "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE", "Access-Control-Allow-Headers": "content-type, x-share-token, x-member", "Access-Control-Max-Age": "600" } : {}) },
      });
    const token = c.req.header("x-share-token") ?? "";
    const event = idOfToken(token) ?? ((token && (await eventOfLink?.(token))) || null);
    return withHeaders(event ? await host.event(event).fetch(as({ by: "link" }, c.req.raw)) : c.json(NO_LINK, 404), headers);
  }

  /** The no-login upload page (routes/upload.ts): a link an AI gave its user. */
  const upload = async (c: Context) => {
    const ledger = idOfToken(c.req.header("x-upload-token") ?? "");
    const res = ledger ? await host.ledger(ledger).fetch(as({ by: "link" }, c.req.raw)) : null;
    return withHeaders(res && res.status !== 404 ? res : c.json(NO_UPLOAD, 404), { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  };
  app.all("/upload/*", upload);
  app.all("/upload", upload);

  // ---------- AI apps (MCP) ----------

  const issuer = signIn?.bearer && signIn.issuer;
  // Where a client learns who signs people in (RFC 9728).
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])
    app.get(path, (c) => {
      if (!settings.MCP_URL || !issuer) return c.json({ error: "not found" }, 404);
      return c.json({ resource: settings.MCP_URL, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: ["openid", "offline_access"], resource_name: "tally" }, 200, { "Access-Control-Allow-Origin": "*" });
    });

  /** The app a bearer token speaks for, and whose ledger. Never a cookie. `ledger` null: an account that has none yet. */
  async function appOf(req: Request): Promise<{ client: string; who: string; ledger: string | null } | null> {
    const token = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return null;
    if (settings.API_TOKEN && (await sameSecret(token, settings.API_TOKEN))) return { client: OWN_TOKEN, who: OWN_TOKEN, ledger: owner ?? null };
    const account = await signIn?.bearer?.(token);
    return account ? { client: account.client, who: account.id, ledger: account.ledger ?? null } : null;
  }

  app.all("/mcp", async (c) => {
    if (!settings.MCP_URL) return c.json({ error: "not found" }, 404);
    const who = await appOf(c.req.raw);
    if (!who) {
      const mcp = new URL(settings.MCP_URL);
      const invalid = c.req.header("authorization") ? ', error="invalid_token"' : "";
      return c.json({ error: "Not signed in" }, 401, { "WWW-Authenticate": `Bearer resource_metadata="${mcp.origin}/.well-known/oauth-protected-resource${mcp.pathname}", scope="openid offline_access"${invalid}` });
    }
    if ((await mayCall?.(who.who)) === false) return c.json({ error: "Too many calls. Wait a minute, then go on." }, 429, { "Retry-After": "60" });
    if (!who.ledger) return c.json({ error: "This account has no tally yet. Open tally and sign in once, then connect again." }, 403);
    return host.ledger(who.ledger).fetch(as({ by: "app", client: who.client }, c.req.raw));
  });

  // ---------- the bank sends you back ----------

  /**
   * GET /bank/callback?code=…&state=…  after you allow access. It only passes you on to /bank/finish: a page on another
   * site brought you here, so a SameSite=Strict sign-in cookie isn't sent yet.
   */
  app.get("/bank/callback", (c) => {
    const next = `/bank/finish${new URL(c.req.url).search}`.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    return c.html(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${next}"><title>tally</title><a href="${next}">Continue</a>`, 200, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  });

  // ---------- everything else is a ledger's ----------

  /** Passes the request on to the ledger of who is calling. */
  async function toLedger(c: Context, nobody: () => Response): Promise<Response> {
    if (c.req.path.startsWith("/api/") && c.req.query("demo") === "1") return host.ledger(DEMO).fetch(as({ by: "demo" }, c.req.raw));
    const who = await whoIsCalling(authEnv, c.req.raw);
    if (!who) return nobody();
    const ledger = who.by === "token" ? owner : who.ledger;
    if (!ledger) return c.json({ error: who.by === "token" ? "The API token opens no ledger here (createFront's `owner`)." : "This account opens no ledger." }, 403);
    const caller: Caller = who.by === "token" ? { by: "token", owner: true } : { by: "account", owner: ledger === owner, email: who.user.email, name: who.user.name };
    const res = await host.ledger(ledger).fetch(as(caller, c.req.raw));
    return who.by === "session" && who.renew?.length ? withHeaders(res, {}, who.renew) : res;
  }
  const notSignedIn = (c: Context) => () => c.json({ error: "Not signed in" }, 401, { "WWW-Authenticate": 'Bearer realm="tally"' });
  app.get("/bank/finish", (c) => toLedger(c, () => backFromBank("Not connected: sign in to tally in this browser, then connect the bank again.")));
  for (const path of ["/api/*", "/import/*", "/match"]) app.all(path, (c) => toLedger(c, notSignedIn(c)));

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof AuthUnavailable) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: "Something went wrong here. Try again." }, 500);
  });

  return {
    fetch: async (req) => app.fetch(req),

    async mail({ from, to, raw }) {
      const ledger = await ledgerOfSender?.(plain(from));
      if (!ledger) return { forward: true };
      const res = await host.ledger(ledger).fetch(as({ by: "mail" }, new Request(`https://ledger.tally/mail?${new URLSearchParams({ from, to })}`, { method: "POST", body: raw })));
      if (!res.ok) throw new Error(`The ledger didn't take the email (${res.status}).`);
      const said = (await res.json()) as { passOn?: true; reply?: string };
      return said.reply ? { reply: said.reply } : { forward: true };
    },

    async watch(ids) {
      const failed: string[] = [];
      for (const id of ids) {
        const res = await host.ledger(id).fetch(as({ by: "watch" }, new Request("https://ledger.tally/plan", { method: "POST" }))).catch((e) => (console.error("watch", id, e), null));
        // 404: nothing was ever written there, so there is nothing to wake.
        if (!res || (!res.ok && res.status !== 404)) failed.push(id);
        await res?.body?.cancel();
      }
      return { failed };
    },
  };
}

/** The same answer with these headers too: one from another object or process can't be changed. */
function withHeaders(res: Response, headers: Record<string, string>, cookies: string[] = []): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  for (const cookie of cookies) out.headers.append("Set-Cookie", cookie);
  return out;
}
