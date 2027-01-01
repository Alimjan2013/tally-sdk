import { Hono } from "hono";
import { checksNow, fileByReceipt, pipelineNow, watched } from "../ingest";
import { JOB } from "../../core/alerts";
import { listAlerts, recordJob, setAlertStatus } from "../../sqlite/alerts";
import { WHOSE, type Whose } from "../../core/joint";
import { type AppType, st } from "../context";
import { route } from "../route";
import { view } from "../reads";

export const inboxRoutes = new Hono<AppType>();

// ---------- Inbox: the judgment engine's open questions ----------

/**
 * GET /api/inbox -> what tally isn't sure about, with recommended answers:
 *   suggestions: { rowId: {kind, category, confidence, reason, step} } for rows needing review
 *   joint:       joint payments one of you put back: whose cost was it?
 *   documents:   waiting receipts/invoices with their best payments
 *   recurring:   monthly payments to confirm, and price changes
 *   auto:        what tally decided on its own lately (each can be undone)
 */
inboxRoutes.get("/inbox", async (c) => {
  const store = st(c);
  const [saved, alerts] = await Promise.all([view(store, "inbox"), listAlerts(store.db).catch((e) => (console.error("alerts", e), []))]);
  return c.json({ alerts, ...saved });
});

// ---------- Alerts: balances that don't add up, jobs that failed ----------

/** PATCH /api/alerts/:id {status: dismissed|open} -> "Seen it" (stays closed), or undo that. */
route(inboxRoutes, "patch", "/alerts/:id", { body: (b) => (b?.status === "dismissed" || b?.status === "open" ? { status: b.status as "dismissed" | "open" } : "status must be dismissed or open") }, (c, { status }, id) => setAlertStatus(st(c).db, id, status));

/** POST /api/checks/run -> the daily check now (balances, bank connections); returns the open alerts. */
route(inboxRoutes, "post", "/checks/run", { ids: [] }, async (c) => {
  const db = st(c).db;
  await recordJob(db, JOB.check, () => checksNow(c.env));
  return { alerts: await listAlerts(db) };
});

/** POST /api/inbox/documents/:receiptId/link {rowId} -> this document belongs to that payment, which is filed by it; `decision` undoes both. */
route(inboxRoutes, "post", "/inbox/documents/:receiptId/link", { ids: [], body: (b) => ({ rowId: String(b?.rowId ?? "") }) }, async (c, { rowId }) => {
  const { row, batch } = await st(c).receipts.link(c.req.param("receiptId") ?? "", rowId);
  return { row: (await fileByReceipt(c.env, row.id)) ?? row, decision: batch };
});

/** POST /api/joint/:id {whose: me|partner|shared} -> whose cost this joint payment was; `batch` undoes it. */
route(inboxRoutes, "post", "/joint/:id", { body: (b) => (WHOSE.includes(b?.whose) ? { whose: b.whose as Whose } : "whose must be shared, me or partner") }, (c, { whose }, id) => st(c).joint.answer(id, whose));

/** POST /api/decisions/:id/undo -> puts back what an automatic decision changed; the row returns to the Inbox. */
route(inboxRoutes, "post", "/decisions/:id/undo", {}, (c, _, id) => st(c).decisions.undo(id));

/** PATCH /api/recurring/:id {status?: active|dismissed|suggested, seen?: true} -> track it, drop it, or note its new price. */
route(inboxRoutes, "patch", "/recurring/:id", { body: (b) => b ?? {} }, async (c, body, id) => {
  const status = ["active", "dismissed", "suggested"].includes(body.status) ? body.status : null;
  const r = await st(c).recurring.set(id, { status: status ?? undefined, seen: !!body.seen });
  return { ok: true, ...r };
});

/** POST /api/recurring {rowId, status: active|dismissed|suggested|null, every?: month|year} -> whether this payment comes back; null forgets the answer. */
route(inboxRoutes, "post", "/recurring", {
  body: (b) => {
    if (b?.status !== null && !["active", "dismissed", "suggested"].includes(b?.status)) return "status must be active, dismissed, suggested or null";
    if (b.every !== undefined && b.every !== "month" && b.every !== "year") return "every must be month or year";
    return { rowId: String(b.rowId ?? ""), status: b.status as "active" | "dismissed" | "suggested" | null, every: b.every as "month" | "year" | undefined };
  },
  ids: [],
}, async (c, { rowId, ...change }) => ({ ok: true, ...(await st(c).recurring.setFor(rowId, change)) }));

/** POST /api/engine/run -> run the whole pipeline now (rules, transfers, receipts, settle-up, model, recurring). */
route(inboxRoutes, "post", "/engine/run", { ids: [] }, (c) => watched(c.env, () => pipelineNow(c.env)));
