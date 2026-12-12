import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { checksNow, pipelineNow } from "../ingest";
import { describe as describeAlert, JOB, listAlerts, recordJob, setAlertStatus } from "../../core/alerts";
import { decisionsRequest, readChoice, historyConfidence, historyFor, isShopQuestion, listRecurring, priceChanged, recentAuto, setRecurring, suggestionsFor, undoDecision } from "../../core/engine/engine";
import { engineStore, type AppType } from "../context";
import { route } from "../route";

export const inboxRoutes = new Hono<AppType>();

// ---------- Inbox: the judgment engine's open questions ----------

/**
 * GET /api/inbox -> what tally isn't sure about, with recommended answers:
 *   suggestions: { rowId: {kind, category, confidence, reason, step} } for rows needing review
 *   documents:   waiting receipts/invoices with their best payments
 *   recurring:   monthly payments to confirm, and price changes
 *   auto:        what tally decided on its own lately (each can be undone)
 */
inboxRoutes.get("/inbox", async (c) => {
  const store = engineStore(c.env);
  const [suggestions, waiting, recurring, auto, alerts] = await Promise.all([
    suggestionsFor(store.db),
    store.waitingWithSuggestions(),
    listRecurring(store.db),
    recentAuto(store.db),
    listAlerts(store.db).catch((e) => (console.error("alerts", e), [])),
  ]);
  return c.json({
    alerts,
    suggestions,
    documents: waiting.map(({ receipt: r, suggestions: s }) => ({
      receiptId: r.receiptId,
      date: r.date,
      store: r.store ?? null,
      total: r.total,
      currency: r.currency ?? "EUR",
      kind: r.docKind ?? null,
      note: r.note ?? null,
      dueDate: r.dueDate ?? null,
      items: r.items.length,
      candidates: s,
    })),
    recurring: recurring.filter((r) => r.status === "suggested" || priceChanged(r)).map((r) => ({ ...r, priceChanged: priceChanged(r) })),
    tracked: recurring.filter((r) => r.status === "active"),
    auto,
  });
});

// ---------- Alerts: balances that don't add up, jobs that failed ----------

/** GET /api/alerts[?all=1] -> open alerts (newest first), or every alert. */
route(inboxRoutes, "get", "/alerts", { ids: [] }, async (c) => ({ alerts: await listAlerts(engineStore(c.env).db, c.req.query("all") ? "all" : "open") }));

/** PATCH /api/alerts/:id {status: dismissed|open} -> "Seen it" (stays closed), or undo that. */
route(inboxRoutes, "patch", "/alerts/:id", { body: (b) => (b?.status === "dismissed" || b?.status === "open" ? { status: b.status as "dismissed" | "open" } : "status must be dismissed or open") }, (c, { status }, id) => setAlertStatus(engineStore(c.env).db, id, status));

/** POST /api/checks/run -> the daily check now (balances, bank connections); returns the open alerts. */
route(inboxRoutes, "post", "/checks/run", { ids: [] }, async (c) => {
  const db = engineStore(c.env).db;
  await recordJob(db, JOB.check, () => checksNow(c.env));
  return { alerts: await listAlerts(db) };
});

/** POST /api/inbox/documents/:receiptId/link {rowId} -> this document belongs to that payment. */
route(inboxRoutes, "post", "/inbox/documents/:receiptId/link", { ids: [], body: (b) => ({ rowId: String(b?.rowId ?? "") }) }, async (c, { rowId }) => ({
  row: await engineStore(c.env).linkReceipt(c.req.param("receiptId") ?? "", rowId),
}));

/** POST /api/decisions/:id/undo -> puts back what an automatic decision changed; the row returns to the Inbox. */
route(inboxRoutes, "post", "/decisions/:id/undo", {}, (c, _, id) => undoDecision(engineStore(c.env).db, id));

/** PATCH /api/recurring/:id {status?: active|dismissed|suggested, seen?: true} -> track it, drop it, or note its new price. */
route(inboxRoutes, "patch", "/recurring/:id", { body: (b) => b ?? {} }, async (c, body, id) => {
  const status = ["active", "dismissed", "suggested"].includes(body.status) ? body.status : null;
  const r = await setRecurring(engineStore(c.env).db, id, { status: status ?? undefined, seen: !!body.seen }).catch(() => null);
  if (!r) throw new HTTPException(404, { message: "not found" });
  return { ok: true, ...r };
});

/**
 * POST /api/engine/decisions-check -> asks the Decisions API about your 3 latest card payments and
 * returns its raw answer next to how tally reads it (no rows change). To check the model and key.
 */
inboxRoutes.post("/engine/decisions-check", async (c) => {
  const store = engineStore(c.env);
  if (!c.env.OPENAI_API_KEY || !c.env.DECISIONS_MODEL) return c.json({ error: "OPENAI_API_KEY or DECISIONS_MODEL is not set" }, 503);
  const rows = (await store.listTxns(new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)))
    .filter((r) => r.kind === "Spend" && (r.amountEur ?? 0) < 0 && r.category)
    .slice(0, 3);
  const move = (await store.know()).tags?.answers?.move;
  const categories = [...new Set((await store.categoryOptions()).filter((x) => x !== move))];
  const body = decisionsRequest(c.env.DECISIONS_MODEL, rows, categories, {}, new Map());
  const res = await fetch("https://api.openai.com/v1/decisions", { method: "POST", headers: { Authorization: `Bearer ${c.env.OPENAI_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const raw: any = await res.json().catch(async () => ({ text: await res.text().catch(() => "") }));
  const answers: any[] = Array.isArray(raw?.answers) ? raw.answers : Object.values(raw?.answers ?? {});
  return c.json({ status: res.status, rows: rows.map((r) => ({ id: r.id, name: r.name, category: r.category, read: readChoice(answers.find((a) => a?.name === r.id)) })), raw });
});

/** POST /api/engine/run -> run the whole pipeline now (rules, transfers, receipts, settle-up, model, recurring). */
route(inboxRoutes, "post", "/engine/run", { ids: [] }, (c) => (engineStore(c.env), pipelineNow(c.env)));
