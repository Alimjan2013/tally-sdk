import { Hono } from "hono";
import { answerAuth, AuthUnavailable, authEnabled, tokenSession, whoIsCalling, type Who } from "../auth";
import type { StoreEnv } from "../core/store-env";
import { HTTPException } from "hono/http-exception";
import { forUser, rootDb, storeFor, usesStore } from "../core/store-env";
import { DEMO_ID, OWNER_ID, openLedger, userForLogin } from "../core/users";
import type { AppType } from "./context";
import { ensureDemo } from "./migrate";
import { warmSoon } from "./views";
import { bankRoutes } from "./routes/bank";
import { ledgerRoutes } from "./routes/ledger";
import { receiptsRoutes } from "./routes/receipts";
import { balancesRoutes } from "./routes/balances";
import { sourcesAccountsRoutes } from "./routes/sources-accounts";
import { rulesRoutes } from "./routes/rules";
import { inboxRoutes } from "./routes/inbox";
import { reportsRoutes } from "./routes/reports";
import { peopleRoutes } from "./routes/people";
import { importsRoutes } from "./routes/imports";
import { logoRoutes } from "./routes/logo";
import { groupRoutes } from "./routes/groups";
import { settingsRoutes } from "./routes/settings";
import { aiRoutes } from "./routes/ai";

/**
 * JSON API for the web UI. Every request works on one user's data: the API token is the owner,
 * a signed-in account is its own user. Demo mode (?demo=1) is the demo user, needs no token,
 * and its edits are thrown away by the nightly reset.
 */
const api = new Hono<AppType>();

/** How the app should ask you to sign in: an account or the API token. */
api.get("/auth-config", (c) => c.json({ signIn: authEnabled(c.env) ? "account" : "token" }));

/** Sign in, sign out and the session: Neon Auth, or the app's own accounts (see src/auth.ts). */
api.all("/auth/*", (c) => answerAuth(c.env, c.req.raw, c.req.path.replace(/^\/api\/auth/, "")));

/** POST {token} swaps the API token for a cookie, DELETE ends it (see src/auth.ts). */
api.on(["POST", "DELETE"], "/session", (c) => tokenSession(c.env, c.req.raw));

/** Shop logos for <img> tags, which can't send a token (routes/logo.ts: known shops only). */
api.route("/", logoRoutes);

/** Whose data a caller works on: the API token is the owner; an account is its own user, made on first sight. */
export async function userIdOf(env: StoreEnv, who: NonNullable<Who>): Promise<string> {
  if (who.by === "token") return OWNER_ID;
  return who.ledger ? openLedger(rootDb(env), who.ledger, who.user) : userForLogin(rootDb(env), who.user);
}

api.use("*", async (c, next) => {
  const isDemo = c.req.query("demo") === "1";
  c.set("demo", isDemo);
  if (isDemo) {
    // The demo user: made-up rows in the same database, and none of the real secrets (no bank, no AI model).
    if (!usesStore(c.env)) return c.json({ error: "No database is set up (DATABASE_URL)." }, 503);
    await ensureDemo(c.env);
    c.env = forUser({ DATABASE_URL: c.env.DATABASE_URL } as typeof c.env, DEMO_ID);
  } else {
    const who = await whoIsCalling(c.env, c.req.raw);
    if (!who) return c.json({ error: "Not signed in" }, 401);
    c.set("who", who);
    if (!usesStore(c.env)) return c.json({ error: "No database is set up (DATABASE_URL)." }, 503);
    c.env = forUser(c.env, await userIdOf(c.env, who));
  }
  c.set("store", storeFor(c.env));
  await next();
  const who = c.get("who");
  if (who?.by === "session") for (const cookie of who.renew ?? []) c.header("Set-Cookie", cookie, { append: true });
  // A write moved the core: build the read side again in the background, so the app's next reads are lookups.
  if (c.req.method !== "GET" && c.res.status < 400 && !c.req.query("dryRun")) {
    const store = storeFor(c.env);
    try {
      c.executionCtx.waitUntil(warmSoon(store));
    } catch {
      // No execution context (tests, scripts): the next read builds it instead.
    }
  }
});

/** GET /api/me -> who is signed in (an account, or the API token). */
api.get("/me", (c) => {
  if (c.get("demo")) return c.json({ by: "demo" });
  const who = c.get("who")!;
  const owner = c.env.TALLY_USER_ID === OWNER_ID;
  return c.json(who.by === "session" ? { by: "account", email: who.user.email, name: who.user.name, owner } : { by: "token", owner });
});

api.route("/", bankRoutes);
api.route("/", ledgerRoutes);
api.route("/", receiptsRoutes);
api.route("/", balancesRoutes);
api.route("/", sourcesAccountsRoutes);
api.route("/", rulesRoutes);
api.route("/", inboxRoutes);
api.route("/", reportsRoutes);
api.route("/", peopleRoutes);
api.route("/", importsRoutes);
api.route("/", groupRoutes);
api.route("/", settingsRoutes);
api.route("/", aiRoutes);

api.onError((err, c) => {
  if (err instanceof HTTPException) return err.res ? err.getResponse() : c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: err.message }, err instanceof AuthUnavailable ? err.status : 500);
});

export default api;
