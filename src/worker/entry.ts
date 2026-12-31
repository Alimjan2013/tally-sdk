/**
 * The whole Worker: the JSON API at /api, the curl importer, the bank callback, backups, admin,
 * the receipt email address and the cron jobs. An app adds its own pages with `routes` and passes
 * the optional Notion copy in `mirror` (mirrorToNotion, from the notion-mirror plugin entry).
 */
import { aiKey } from "../core/ai";
import { Hono } from "hono";
import api, { userIdOf } from "./api";
import type { Env } from "./context";
import { aiFor, checksNow, importRaw, pipelineNow, syncNow } from "./ingest";
import { ensureDemo, ensureSchema } from "./migrate";
import { withLink } from "./routes/receipts";
import { shareRoutes } from "./routes/share";
import { uploadRoutes } from "./routes/upload";
import { mcpRoutes, type McpEnv } from "./mcp/server";
import { whoIsCalling, type SignIn } from "../auth";
import { JOB, recordJob } from "../core/alerts";
import { ebClient, ebReady } from "../core/bank/enable-banking";
import { readState, saveSession } from "../core/bank/sync";
import { backupNeon } from "../core/db/backup";
import type { Db } from "../core/db/client";
import { dbStore } from "../core/db/core";
import { runStep } from "../core/pipeline";
import { monthlyReportCron } from "../core/db/reports";
import { buildReply, isForwardingConfirmation, parseEmail, plain, replyText, senderAllowed, type EmailEnv } from "../core/email";
import { trySaveFiles } from "../core/files";
import { daysBefore } from "../core/util";
import { parseSharedBy } from "../core/steps/receipts";
import { dbFor, forUser, rootDb, storeFor, usesStore } from "../core/store-env";
import { activeUsers, addUser, findUser, linkLogin, openLedger, OWNER_ID, userOfLogin } from "../core/users";
import { getSource, SOURCES } from "../sources/index";
import { warm } from "./views";

export type WorkerEnv = Env & EmailEnv & McpEnv & {
  /** Origins of the shared-event page (its own host), for CORS on /share. */
  SHARE_ORIGINS?: string;
  /** Where mail that isn't a receipt goes (a verified Email Routing address of yours). */
  FORWARD_TO?: string;
  /** Notion token and database ids, only for the weekly read-only copy. */
  NOTION_TOKEN?: string;
  NOTION_DATABASE_ID?: string;
  GROUPS_DATABASE_ID?: string;
  RECEIPTS_DATABASE_ID?: string;
  BALANCES_DATABASE_ID?: string;
  RULES_DATABASE_ID?: string;
};

export interface NotionTarget { token: string; ledger: string; groups?: string; receipts?: string; balances?: string; rules?: string }
/** The shape of the Notion plugin's mirrorToNotion, so the core needs no import of the plugin. */
export type Mirror = (to: NotionTarget, db: Db, opts: { dryRun?: boolean; maxWrites?: number }) => Promise<{ writes: number; done: boolean; tables: Record<string, any> }>;

export interface WorkerOptions {
  /** Cron expressions; they must match wrangler.toml [triggers]. A cron that is none of these is logged and does nothing. */
  crons?: { bankSync?: string; notionMirror?: string; monthly?: string };
  /** The optional weekly Notion copy (mirrorToNotion from the plugin). */
  mirror?: Mirror;
  /** The card an AI's chat shows for a change (MCP Apps): one HTML file with everything in it. Without it a chat shows text only. */
  mcpChangeView?: string;
  /** Your own accounts instead of Neon Auth (see SignIn in ../auth): who is signed in, and whose tally that opens. Undefined where they aren't set up. */
  signIn?: (env: WorkerEnv) => SignIn | undefined;
  /** The app's own routes on the Worker (a privacy page, ...). */
  routes?: (app: Hono<{ Bindings: WorkerEnv }>) => void;
}

/** "Shared by 4" or "split 4" in the subject splits the payment, like SharedBy in the Shortcut. */
export const sharedByFromSubject = (subject: string) => parseSharedBy(/(?:shared by|split(?: by)?|jaettu)\s*(\d{1,2})/i.exec(subject)?.[1]);

const NO_BUCKET = { error: "backup bucket not set up (no BACKUPS binding)" };

export function createWorker(opts: WorkerOptions = {}) {
  const BANK_SYNC = opts.crons?.bankSync ?? "0 4,16 * * *";
  const NOTION = opts.crons?.notionMirror ?? "0 2 * * 1";
  const MONTHLY = opts.crons?.monthly ?? "0 3 1 * *";
  const app = new Hono<{ Bindings: WorkerEnv }>();

  app.use("*", async (c, next) => {
    if (opts.signIn) c.env = { ...c.env, signIn: opts.signIn(c.env) };
    await ensureSchema(c.env);
    await next();
  });

  const health = (c: any) => c.json({ ok: true, service: "tally", banks: SOURCES.map((x) => x.id) });
  app.get("/", health);
  app.get("/health", health);

  /** 401 unless the API token or a signed-in account. */
  const auth = async (c: any, next: () => Promise<void>) => {
    const who = await whoIsCalling(c.env, c.req.raw);
    if (!who) return c.json({ error: "Not signed in" }, 401, { "WWW-Authenticate": 'Bearer realm="tally"' });
    c.set("who", who);
    await next();
  };
  /** After sign-in: this request works on the caller's own data (the API token is the owner). */
  const asCaller = async (c: any, next: () => Promise<void>) => {
    if (usesStore(c.env)) c.env = forUser(c.env, await userIdOf(c.env, c.get("who")));
    await next();
  };
  /** The person who runs this Worker, with its API token. What spans every user is theirs alone: no account gets in, the first user's own included. */
  const operator = async (c: any, next: () => Promise<void>) => {
    if (c.get("who").by !== "token") return c.json({ error: "Only the API token can do this." }, 403);
    await next();
  };
  for (const path of ["/import/*", "/match"]) app.use(path, auth, asCaller);
  for (const path of ["/backup", "/backups", "/backups/*", "/admin/*"]) app.use(path, auth, operator, asCaller);

  /**
   * POST /import/:bank[?dryRun=1]   bank = revolut | revolut-joint | wise | spankki
   * Body: the statement CSV as text. For Wise, send each currency file separately.
   */
  app.post("/import/:bank", async (c) => {
    let bank = c.req.param("bank");
    if (bank === "revolut" && c.req.query("account") === "joint") bank = "revolut-joint";
    const source = getSource(bank);
    if (!source) return c.json({ error: `unknown bank, use one of ${SOURCES.map((x) => x.id).join(", ")}` }, 400);
    // A wallet's bill needs answers first (which cards are already here), and its account has to wait.
    if (getSource(bank)?.currency) return c.json({ error: "use /api/import/preview and /api/import/statement for this one" }, 400);
    const csv = await c.req.text();
    return c.json(await importRaw(c.env, source.doParse(csv), source.doBalances?.(csv) ?? [], !!c.req.query("dryRun")));
  });

  /**
   * GET /bank/callback?code=…&state=…  The bank sends you back here after you allow access. It only passes you on to
   * /bank/finish: a page on another site brought you here, so a SameSite=Strict sign-in cookie isn't sent yet.
   */
  app.get("/bank/callback", (c) => {
    const next = `/bank/finish${new URL(c.req.url).search}`.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    return c.html(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${next}"><title>tally</title><a href="${next}">Continue</a>`, 200, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  });

  /** GET /bank/finish  saves the bank, for the signed-in user who asked for it and nobody else: a link someone sent you can't join your bank to their tally. */
  app.get("/bank/finish", async (c) => {
    const back = (msg: string) => c.redirect(`/accounts?bank=${encodeURIComponent(msg)}`, 302);
    const { code, state, error, error_description } = c.req.query();
    if (error) return back(`Not connected: ${error_description || error}`);
    const from = state && c.env.API_TOKEN ? await readState(c.env.API_TOKEN, state) : null;
    if (!code || !from) return back("Not connected: the link was too old or not from tally. Try again.");
    if (!usesStore(c.env)) return back("Not connected: bank sync needs the database (DATABASE_URL).");
    const who = await whoIsCalling(c.env, c.req.raw);
    if (!who) return back("Not connected: sign in to tally in this browser, then connect the bank again.");
    const me = await userIdOf(c.env, who);
    if (from.user !== me) return back("Not connected: this link was made by another account. Connect the bank from your own.");
    try {
      const env = forUser(c.env, me);
      const session = await ebClient(env).createSession(code);
      await saveSession(dbFor(env), session, null);
      c.executionCtx.waitUntil(syncNow(env).then((r) => console.log("bank sync after connect", JSON.stringify(r)), (e) => console.error("bank sync failed", e)));
      return back(`connected:${session.aspsp.name}`);
    } catch (e) {
      console.error("bank connect failed", e);
      return back(`Not connected: ${(e as Error).message}`);
    }
  });

  /**
   * POST /match?from=YYYY-MM-DD[&dryRun=1]
   * Links own-account transfers already in the ledger and flags the ones without a pair.
   */
  app.post("/match", async (c) => {
    const from = c.req.query("from") ?? daysBefore(await storeFor(c.env).today(), 90);
    return c.json(await runStep(dbStore(dbFor(c.env)), "transfers", { from }, !!c.req.query("dryRun")));
  });

  /** Every table as CSV in R2: the whole database, every user (rows carry owner_id). */
  const backupNow = (env: WorkerEnv, bucket: R2Bucket) => backupNeon(rootDb(env), bucket);

  /** POST /backup  runs the backup now (the cron does it on the 1st of every month). */
  app.post("/backup", async (c) => {
    if (!c.env.BACKUPS) return c.json(NO_BUCKET, 503);
    return c.json(await backupNow(c.env, c.env.BACKUPS));
  });

  /** GET /backups  lists saved backup files, newest first. */
  app.get("/backups", async (c) => {
    if (!c.env.BACKUPS) return c.json(NO_BUCKET, 503);
    const files: { key: string; size: number; uploaded: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.env.BACKUPS.list({ cursor });
      for (const o of page.objects) if (/^(ledger|neon)\//.test(o.key)) files.push({ key: o.key, size: o.size, uploaded: o.uploaded.toISOString() });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return c.json({ files: files.sort((a, b) => b.key.localeCompare(a.key)) });
  });

  /** GET /backups/ledger/YYYY-MM-DD/expenses.csv  downloads one file. */
  app.get("/backups/*", async (c) => {
    if (!c.env.BACKUPS) return c.json(NO_BUCKET, 503);
    const key = c.req.path.slice("/backups/".length);
    if (!/^(ledger|neon)\/\d{4}-\d{2}-\d{2}\/[a-z_]+\.csv$/.test(key)) return c.json({ error: "bad file name" }, 400);
    const obj = await c.env.BACKUPS.get(key);
    if (!obj) return c.json({ error: "not found" }, 404);
    return new Response(obj.body, {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="tally-${key.split("/")[1]}-${key.split("/")[2]}"` },
    });
  });

  /** Read-only Notion copy (weekly cron, or POST /admin/mirror-notion). The Notion databases are the owner's, so it copies the owner's rows only. */
  const mirrorNow = (env: WorkerEnv, o: { dryRun?: boolean; maxWrites?: number }) =>
    opts.mirror!(
      { token: env.NOTION_TOKEN!, ledger: env.NOTION_DATABASE_ID!, groups: env.GROUPS_DATABASE_ID, receipts: env.RECEIPTS_DATABASE_ID, balances: env.BALANCES_DATABASE_ID, rules: env.RULES_DATABASE_ID },
      dbFor(forUser(env, OWNER_ID)),
      o,
    );

  /**
   * POST /admin/mirror-notion[?dryRun=1][&max=200]
   * Brings the Notion copy up to date. At most `max` Notion writes per call (default 200, so a
   * call stays short); call again while `done` is false.
   */
  app.post("/admin/mirror-notion", async (c) => {
    if (!opts.mirror || !c.env.NOTION_TOKEN || !usesStore(c.env)) return c.json({ error: "needs the Notion plugin, NOTION_TOKEN and the database" }, 503);
    const max = Math.min(Math.max(Number(c.req.query("max") ?? 200) || 200, 1), 800);
    return c.json(await mirrorNow(c.env, { dryRun: !!c.req.query("dryRun"), maxWrites: max }));
  });

  /**
   * POST /admin/users {email, name?}  (API token only, like all of /admin) adds a person with an empty tally of their own.
   * The first account to sign in with that email, verified, opens it. GET /admin/users lists everyone.
   */
  app.post("/admin/users", async (c) => {
    if (!usesStore(c.env)) return c.json({ error: "needs the database" }, 503);
    const body: any = await c.req.json().catch(() => ({}));
    try {
      return c.json({ user: await addUser(rootDb(c.env), String(body.email ?? ""), String(body.name ?? "")) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.get("/admin/users", async (c) => {
    if (!usesStore(c.env)) return c.json({ error: "needs the database" }, 503);
    return c.json({
      users: await rootDb(c.env).query(
        "select id::text, email, name, kind, created_at, array(select login_id from user_logins l where l.user_id = u.id order by l.created_at) as logins from users u order by created_at, id",
      ),
    });
  });

  /**
   * POST /admin/logins {login, user, email?}  says that this account (its id at the auth provider) opens this user's data
   * (an id from GET /admin/users). `email`: their address for receipts by email, when the provider hasn't verified it.
   */
  app.post("/admin/logins", async (c) => {
    if (!usesStore(c.env)) return c.json({ error: "needs the database" }, 503);
    const body: any = await c.req.json().catch(() => ({}));
    if (typeof body.login !== "string" || typeof body.user !== "string" || !body.user) return c.json({ error: "Send {login, user}: which account, and whose data it opens." }, 400);
    try {
      await linkLogin(rootDb(c.env), body.login, body.user, typeof body.email === "string" ? body.email : undefined);
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  opts.routes?.(app);
  /** The no-login page of a shared event (routes/share.ts): a link, no account. */
  app.route("/share", shareRoutes as any);
  /** The no-login upload page (routes/upload.ts): a link an AI gave its user. */
  app.route("/upload", uploadRoutes as any);
  app.route("/api", api as any);
  // An account's first sign-in is the app's to handle: it knows the email, which finds a person added ahead of time.
  app.route("/", mcpRoutes<WorkerEnv>(async (env, who) => {
    const user = who.by === "token" ? OWNER_ID : who.ledger ? await openLedger(rootDb(env), who.ledger) : await userOfLogin(rootDb(env), who.id);
    return user && usesStore(env) ? storeFor(forUser(env, user)) : null;
  }, opts.mcpChangeView));

  /**
   * An email to the receipt address (Cloudflare Email Routing). From a user: read, saved and linked,
   * with a reply saying what happened. Anything else is passed on to FORWARD_TO, or refused.
   */
  async function receiveEmail(message: ForwardableEmailMessage, env: WorkerEnv) {
    const raw = await new Response(message.raw).arrayBuffer();
    const mail = await parseEmail(raw);
    // RECEIPT_SENDERS are the owner's addresses; anyone else sends from the address their account has proved.
    const userId = isForwardingConfirmation(mail.subject, mail.from) ? null
      : senderAllowed(env, message.from) ? OWNER_ID
      : usesStore(env) ? await findUser(rootDb(env), plain(message.from))
      : null;
    if (!userId) {
      if (env.FORWARD_TO) await message.forward(env.FORWARD_TO);
      else message.setReject("This address only takes receipts from people who use tally with this email.");
      return { status: "passed-on" };
    }
    let result: { status: string; message: string };
    if (!usesStore(env) || !aiKey(env)) result = { status: "error", message: "tally can't read receipts right now (no data store or AI model set up)." };
    else {
      // The photos and PDFs (to see in the app) and the whole email, in one document folder.
      const key = await trySaveFiles(env.BACKUPS, [
        ...(mail.doc.photos ?? []),
        ...(mail.doc.pdfs ?? []).map((p) => ({ data: p.data, type: "application/pdf", name: p.name })),
        { data: raw, type: "message/rfc822", name: "mail.eml" },
      ], userId);
      try {
        const res = await storeFor(forUser(env, userId)).autoReceipt(aiFor(forUser(env, userId)), mail.doc, {
          source: "email",
          fileKey: key,
          sharedBy: sharedByFromSubject(mail.subject),
        });
        result = env.APP_URL ? withLink(res, env.APP_URL.replace(/\/$/, "")) : res;
      } catch (e) {
        console.error("email receipt failed", e);
        result = { status: "error", message: `Not saved: ${(e as Error).message}` };
      }
    }
    console.log("email receipt", JSON.stringify({ status: result.status, message: result.message }));
    try {
      const { EmailMessage } = await import("cloudflare:email");
      const text = replyText(result, mail.skipped);
      await message.reply(new EmailMessage(message.to, message.from, buildReply({ from: message.to, to: message.from, subject: mail.subject, inReplyTo: mail.messageId, references: mail.references, text })));
    } catch (e) {
      console.error("reply not sent", e);
    }
    return result;
  }

  /** Cron: bank sync + pipeline + daily check twice a day, Notion copy weekly, report and backup monthly. */
  async function scheduled(event: ScheduledController, env: WorkerEnv, ctx: ExecutionContext) {
    await ensureSchema(env);
    if (event.cron === NOTION) {
      if (!opts.mirror || !env.NOTION_TOKEN || !usesStore(env)) return;
      // Awaited, not waitUntil: a cron may run up to 15 minutes, which a few hundred writes need.
      const r = await recordJob(dbFor(forUser(env, OWNER_ID)), JOB.mirror, () => mirrorNow(env, { maxWrites: 700 }));
      console.log("notion mirror", JSON.stringify({ writes: r.writes, done: r.done, tables: Object.fromEntries(Object.entries(r.tables).map(([k, v]) => [k, { created: v!.created, updated: v!.updated, archived: v!.archived, left: v!.left, errors: v!.errors }])) }));
      return;
    }
    if (event.cron !== BANK_SYNC && event.cron !== MONTHLY) {
      console.error("unknown cron, nothing run", event.cron, "(set it in createWorker({ crons }))");
      return;
    }
    if (!usesStore(env)) return;
    // Every job below runs once per user, on that user's rows only (the demo user is reset instead).
    const users = await activeUsers(rootDb(env));
    if (event.cron === BANK_SYNC) {
      // The demo account starts over (made-up rows; nobody else's data is touched).
      ctx.waitUntil(ensureDemo(env, true).catch((e) => console.error("demo reset failed", e)));
      // Sync the banks (when set up), then run the whole pipeline once: documents keep matching for
      // weeks, and recurring payments are checked even on days with no new rows. Each step's failure
      // becomes an alert in that user's Inbox (and clears on the next success); the daily check runs last.
      for (const user of users) {
        const uenv = forUser(env, user.id);
        const db = dbFor(uenv);
        const log = (what: string, r: unknown) => console.log(what, JSON.stringify({ user: user.id, ...(r as object) }));
        const sync = ebReady(uenv) ? recordJob(db, JOB.sync, () => syncNow(uenv)).then((r) => log("bank sync", r), (e) => console.error("bank sync failed", user.id, e)) : Promise.resolve();
        ctx.waitUntil(
          sync
            .then(() => recordJob(db, JOB.engine, () => pipelineNow(uenv)))
            .then((r) => log("engine", r), (e) => console.error("engine failed", user.id, e))
            .then(() => recordJob(db, JOB.check, () => checksNow(uenv)))
            .then((r) => log("daily check", r), (e) => console.error("daily check failed", user.id, e))
            // New rows are in: build the read side now, so opening the app is a lookup.
            .then(() => warm(storeFor(uenv))),
        );
      }
      return;
    }
    // The monthly run: last month's report for each user, then the backup of the whole database.
    for (const user of users) {
      const uenv = forUser(env, user.id);
      ctx.waitUntil(
        recordJob(dbFor(uenv), JOB.report, () => monthlyReportCron(storeFor(uenv))).then(
          (r) => console.log("monthly report saved", JSON.stringify({ user: user.id, ...r })),
          (e) => console.error("monthly report failed", user.id, e),
        ),
      );
    }
    const bucket = env.BACKUPS;
    ctx.waitUntil(
      // A failed backup shows in the owner's Inbox.
      recordJob(dbFor(forUser(env, OWNER_ID)), JOB.backup, (): Promise<unknown> => {
        if (!bucket) throw new Error("No R2 bucket is bound to the Worker (BACKUPS), so nothing was saved.");
        return backupNow(env, bucket);
      }).then(
        (r) => console.log("backup saved", JSON.stringify(r)),
        (e) => {
          console.error("backup failed", e);
          throw e;
        },
      ),
    );
  }

  return {
    app,
    fetch: app.fetch,
    email: async (message: ForwardableEmailMessage, env: WorkerEnv) => void (await receiveEmail(message, env)),
    /** The email handler with its result (what the reply says), for tests. */
    receiveEmail,
    scheduled,
  };
}
