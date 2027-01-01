/** One person's ledger: the whole JSON API of their books, their jobs, and what an AI or a link of theirs may do. */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { aiKey } from "../core/ai";
import { buildReply, isForwardingConfirmation, parseEmail, replyText } from "../core/email";
import { formPhotos } from "./routes/receipts";
import { readReceipt } from "../core/receipts";
import { parseSharedBy } from "../core/steps/receipts";
import { daysBefore } from "../core/util";
import { getSource, SOURCES } from "../sources/index";
import { listBackups, saveBackup } from "../sqlite/backup";
import { migrate, stepsIn } from "../sqlite/migrate";
import { ledgerStore } from "../sqlite/ledger";
import { LEDGER } from "../sqlite/schema";
import { emptied } from "../sqlite/empty";
import { copyOf } from "./copy";
import { callerOf, st, type AppType, type Caller, type LedgerCtx } from "./context";
import { seedDemo } from "./demo-seed";
import { trySaveFiles } from "./files";
import { aiFor, importRaw } from "./ingest";
import { planned, runDue } from "./jobs";
import { mcpRoutes } from "./mcp/server";
import { DEMO, type Platform, type Unit, type UnitOptions } from "./platform";
import { route } from "./route";
import { aiRoutes } from "./routes/ai";
import { balancesRoutes } from "./routes/balances";
import { bankFinish, bankRoutes } from "./routes/bank";
import { groupRoutes } from "./routes/groups";
import { importsRoutes } from "./routes/imports";
import { inboxRoutes } from "./routes/inbox";
import { ledgerRoutes } from "./routes/ledger";
import { peopleRoutes } from "./routes/people";
import { receiptsRoutes, withLink } from "./routes/receipts";
import { reportsRoutes } from "./routes/reports";
import { rulesRoutes } from "./routes/rules";
import { settingsRoutes } from "./routes/settings";
import { sourcesAccountsRoutes } from "./routes/sources-accounts";
import { uploadRoutes } from "./routes/upload";
import { eventOf, groupsOf, sharedIds, tellEvents } from "./shared-events";

// ---------- the API ----------

const api = new Hono<AppType>();

/** GET /api/me -> who is signed in (an account, or the API token). */
api.get("/me", (c) => {
  const who = c.get("who");
  return c.json(who.by === "account" ? { by: who.by, email: who.email, name: who.name, owner: who.owner } : who);
});
for (const routes of [bankRoutes, ledgerRoutes, receiptsRoutes, balancesRoutes, sourcesAccountsRoutes, rulesRoutes, inboxRoutes, reportsRoutes, peopleRoutes, importsRoutes, groupRoutes, settingsRoutes, aiRoutes]) api.route("/", routes);

const NO_FILES = { error: "Files aren't kept here, so there are no backups." };
/** GET /api/backups -> this ledger's saved copies, newest first; /api/backups/YYYY-MM-DD is one of them. POST makes one now (it is made every night too). */
api.get("/backups", async (c) => (c.env.files ? c.json({ files: await listBackups(c.env.files, c.env.id) }) : c.json(NO_FILES, 503)));
api.post("/backups", async (c) => (c.env.files ? c.json({ key: await saveBackup(c.env.files, c.env.id, st(c).db, c.env.now()) }) : c.json(NO_FILES, 503)));

api.get("/backups/:day", async (c) => {
  const copy = c.env.files && (await listBackups(c.env.files, c.env.id)).find((f) => f.day === c.req.param("day"));
  const file = copy && (await c.env.files!.get(copy.key));
  if (!file) return c.json({ error: "not found" }, 404);
  return new Response(file.body, { headers: { "Content-Type": "application/x-ndjson", "Content-Disposition": `attachment; filename="tally-${copy.day}.ndjson"` } });
});

/** GET /api/copy -> all of it as one zip, with the photos and PDFs, to keep somewhere else (copy.ts). */
api.get("/copy", async (c) => {
  const { name, body } = await copyOf(c.env);
  return new Response(body, { headers: { "Content-Type": "application/zip", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="${name}"` } });
});

/**
 * POST /api/mirror[?dryRun=1][&max=200]  brings the optional copy up to date (options.mirror). At most `max` writes per call
 * (default 200, so a call stays short); call again while `done` is false.
 */
api.post("/mirror", async (c) => {
  const { mirror } = c.env.options;
  if (mirror?.ledger !== c.env.id) return c.json({ error: "This ledger has no copy set up." }, 503);
  return c.json(await mirror.run(st(c).store, { dryRun: !!c.req.query("dryRun"), maxWrites: Math.min(Math.max(Number(c.req.query("max") ?? 200) || 200, 1), 800) }));
});

const app = new Hono<AppType>();

app.route("/api", api);
app.route("/", bankFinish);
app.route("/", mcpRoutes);
app.route("/upload", uploadRoutes);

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
  if (source.currency) return c.json({ error: "use /api/import/preview and /api/import/statement for this one" }, 400);
  const csv = await c.req.text();
  return c.json(await importRaw(c.env, source.doParse(csv), source.doBalances?.(csv) ?? [], !!c.req.query("dryRun")));
});

/**
 * POST /match?from=YYYY-MM-DD[&dryRun=1]
 * Links own-account transfers already in the ledger and flags the ones without a pair.
 */
app.post("/match", async (c) => {
  const from = c.req.query("from") ?? daysBefore(await st(c).today(), 90);
  return c.json(await st(c).step("transfers", { from }, !!c.req.query("dryRun")));
});

// ---------- what isn't a person ----------

/** A friend changed a shared event: your part of it goes on your bank rows. */
route(app, "post", "/event/changed", {}, (c) => st(c).step("groups"));

/** Photos from a shared event's page, already checked there: read as one AI call of this ledger. */
app.post("/event/scan", async (c) => {
  const form = await formPhotos(c.req.raw);
  if (typeof form === "string") return c.json({ error: form }, 400);
  let refused = false;
  const ai = aiFor(c.env, "scan");
  const fetch = (async (...a: Parameters<typeof ai.fetch>) => {
    const res = await ai.fetch(...a);
    if (res.status === 429 && ((await res.clone().json().catch(() => null)) as any)?.error?.type === "tally_limit") refused = true;
    return res;
  }) as typeof ai.fetch;
  try {
    return c.json(await readReceipt({ ...ai, fetch }, form.photos));
  } catch (e) {
    return c.json({ error: (e as Error).message }, refused ? 429 : 502);
  }
});

/** "Shared by 4" or "split 4" in the subject splits the payment, like SharedBy in the Shortcut. */
export const sharedByFromSubject = (subject: string) => parseSharedBy(/(?:shared by|split(?: by)?|jaettu)\s*(\d{1,2})/i.exec(subject)?.[1]);

/** An email from this ledger's owner: a receipt is read, saved and linked. Answers with the reply to send. */
app.post("/mail", async (c) => {
  const raw = await c.req.arrayBuffer();
  const mail = await parseEmail(raw);
  if (isForwardingConfirmation(mail.subject, mail.from)) return c.json({ passOn: true });
  const { settings } = c.env;
  let result: { status: string; message: string };
  if (!aiKey(settings)) result = { status: "error", message: "tally can't read receipts right now (no AI model set up)." };
  else {
    // The photos and PDFs (to see in the app) and the whole email, in one document folder.
    const fileKey = await trySaveFiles(
      c.env.files,
      [...(mail.doc.photos ?? []), ...(mail.doc.pdfs ?? []).map((p) => ({ data: p.data, type: "application/pdf", name: p.name })), { data: raw, type: "message/rfc822", name: "mail.eml" }],
      c.env.id,
    );
    try {
      const res = await st(c).autoReceipt(aiFor(c.env), mail.doc, { source: "email", fileKey, sharedBy: sharedByFromSubject(mail.subject) });
      result = settings.APP_URL ? withLink(res, settings.APP_URL.replace(/\/$/, "")) : res;
    } catch (e) {
      console.error("email receipt failed", e);
      result = { status: "error", message: `Not saved: ${(e as Error).message}` };
    }
  }
  const { from = "", to = "" } = c.req.query();
  return c.json({ status: result.status, reply: buildReply({ from: to, to: from, subject: mail.subject, inReplyTo: mail.messageId, references: mail.references, text: replyText(result, mail.skipped) }) });
});

/** The front asks once a day (`watch`): being asked is enough to plan again. */
app.post("/plan", (c) => c.json({ ok: true }));

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.res ? err.getResponse() : c.json({ error: err.message }, err.status);
  console.error("ledger", c.env.id, err);
  return c.json({ error: err.message }, 500);
});

// ---------- the ledger ----------

/** The paths each caller reaches. People and scripts reach the rest. */
const ONLY: Partial<Record<Caller["by"], RegExp>> = { app: /^\/mcp$/, link: /^\/upload(\/|$)/, event: /^\/event\//, mail: /^\/mail$/, watch: /^\/plan$/ };
const mayReach = (who: Caller, path: string) => (ONLY[who.by] ? ONLY[who.by]!.test(path) : !Object.values(ONLY).some((re) => re.test(path)));

export function createLedger(id: string, platform: Platform, options: UnitOptions): Unit {
  const { db, host, files, later, wakeAt } = platform;
  const demo = id === DEMO;
  const ownFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const store = ledgerStore(db, { fetch: ownFetch, groups: groupsOf(db, id, host) });

  async function resetDemo() {
    for (const event of await sharedIds(db)) await eventOf(host.event(event), id).tell(null).catch((e) => console.error("demo event", e));
    await emptied(db);
    await seedDemo(store);
  }
  const ctx: LedgerCtx = {
    id,
    store,
    // The demo has none of the secrets: no bank, no AI model.
    settings: demo ? {} : options.settings,
    options,
    host,
    files: demo ? undefined : files,
    fetch: ownFetch as typeof fetch,
    later,
    now: options.now ?? (() => new Date()),
    // Whoever opens the demo meanwhile waits for it.
    resetDemo: () => (ready = resetDemo().catch((e) => ((ready = null), Promise.reject(e)))),
  };

  let ready: Promise<void> | null = null;
  const open = () =>
    (ready ??= (async () => {
      await migrate(db, LEDGER);
      if (demo && !(await store.store.load()).things.length) await seedDemo(store);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  /** The moment last asked for, so the platform is only told when it moves. */
  let armed: number | null | undefined;
  async function plan(again = false) {
    const next = await planned(ctx);
    if (!again && armed === (next?.getTime() ?? null)) return;
    await wakeAt(next);
    armed = next?.getTime() ?? null;
  }

  return {
    async fetch(req) {
      try {
        const who = callerOf(req);
        const { pathname, searchParams } = new URL(req.url);
        if (!who || !mayReach(who, pathname)) return Response.json({ error: "not found" }, { status: 404 });
        // Anyone can make up an id in a link: only someone signed in makes a ledger.
        if (ready === null && ["link", "event", "watch"].includes(who.by) && (await stepsIn(db)) === null) return Response.json({ error: "not found" }, { status: 404 });
        if (who.by === "event" && !(await open().then(() => sharedIds(db))).includes(who.event)) return Response.json({ error: "not found" }, { status: 404 });
        await open();
        const res = await handler.fetch(req, ctx);
        if (armed === undefined || who.by === "watch") await plan(who.by === "watch");
        if (!["GET", "HEAD"].includes(req.method) && res.status < 400 && !searchParams.has("dryRun")) later(tellEvents(store, id, host).catch((e) => console.error("tell the shared events", id, e)));
        return res;
      } catch (e) {
        console.error("ledger", id, e);
        return Response.json({ error: "Something went wrong here. Try again." }, { status: 500 });
      }
    },
    async wake() {
      if ((await stepsIn(db)) === null) return;
      await open();
      await runDue(ctx);
      await tellEvents(store, id, host).catch((e) => console.error("tell the shared events", id, e));
      await plan(true);
    },
  };
}

/** The app, with who is calling set for its routes. */
const handler = new Hono<AppType>();
handler.use("*", async (c, next) => {
  c.set("who", callerOf(c.req.raw)!);
  await next();
});
handler.route("/", app);
