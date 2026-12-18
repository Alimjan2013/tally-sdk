import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { expectedAt, makeSnapshot, validateCalibrate } from "../../core/balances";
import { st, today, type AppType } from "../context";
import { route } from "../route";
import { view } from "../views";

// ---------- Balances ----------

export const balancesRoutes = new Hono<AppType>();

/** GET /api/balances -> every account's balance (last snapshot + rows since), net worth in EUR. */
balancesRoutes.get("/balances", async (c) => {
  return c.json(await view(st(c), "balances", today()));
});

/**
 * POST /api/balances[?dryRun=1]  body: { account, balance, date?, note? }
 * Calibrates an account to the real balance at the end of `date` (default today).
 * Returns what tally expected and the gap; saves a Manual snapshot unless dryRun.
 */
route(balancesRoutes, "post", "/balances", { body: (b) => b ?? {} }, async (c, body) => {
  const defs = await st(c).accounts.list();
  const input = validateCalibrate(body, today(), defs);
  if (typeof input === "string") throw new HTTPException(400, { message: input });
  const { snaps, rows } = await st(c).balances.summary(today());
  const exp = expectedAt(snaps, rows, input.account, input.date, defs);
  const snap = makeSnapshot(snaps, rows, input, "Manual", defs);
  const result = { expected: snap.expected, gap: snap.gap, rowsSinceLast: exp?.count ?? 0, lastSnapshot: exp?.base ?? null };
  if (c.req.query("dryRun")) return { ...result, saved: false };
  return { ...result, saved: true, snapshot: await st(c).balances.addSnapshot(snap) };
});

/** DELETE /api/balances/:id -> removes a balance check (archives its page). Undo: POST /api/balances/:id/restore. */
route(balancesRoutes, "delete", "/balances/:id", {}, async (c, _, id) => ({ snapshot: await st(c).balances.archiveSnapshot(id, true), removed: true }));
route(balancesRoutes, "post", "/balances/:id/restore", {}, async (c, _, id) => ({ snapshot: await st(c).balances.archiveSnapshot(id, false), removed: false }));
