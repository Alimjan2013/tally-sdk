import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { expectedAt, makeSnapshot, validateCalibrate } from "../../core/balances";
import { addDays, isDay } from "../../core/util";
import { st, type AppType } from "../context";
import { route } from "../route";
import { view } from "../reads";

// ---------- Balances ----------

export const balancesRoutes = new Hono<AppType>();

/** GET /api/balances -> every account's balance (last snapshot + rows since), net worth in EUR. */
balancesRoutes.get("/balances", async (c) => {
  return c.json(await view(st(c), "balances"));
});

/**
 * POST /api/balances[?dryRun=1]  body: { account, balance, date?, note? }
 * Calibrates an account to the real balance at the end of `date` (default today).
 * Returns what tally expected and the gap; saves a Manual snapshot unless dryRun.
 */
route(balancesRoutes, "post", "/balances", { body: (b) => b ?? {} }, async (c, body) => {
  const [defs, today] = await Promise.all([st(c).accounts.list(), st(c).today()]);
  // Someone further east can already be in tomorrow.
  const input = validateCalibrate({ ...body, date: body?.date ?? today }, addDays(today, 1), defs);
  if (typeof input === "string") throw new HTTPException(400, { message: input });
  const { snaps, rows, summary } = await st(c).balances.summary(today);
  const exp = expectedAt(snaps, rows, input.account, input.date, defs, summary.rates);
  const snap = makeSnapshot(snaps, rows, input, "Manual", defs, summary.rates);
  const result = { expected: snap.expected, gap: snap.gap, rowsSinceLast: exp?.count ?? 0, lastSnapshot: exp?.base ?? null };
  if (c.req.query("dryRun")) return { ...result, saved: false };
  return { ...result, saved: true, snapshot: await st(c).balances.addSnapshot(snap) };
});

/** DELETE /api/balances/:id -> removes a balance check (archives its page). Undo: POST /api/balances/:id/restore. */
route(balancesRoutes, "delete", "/balances/:id", {}, async (c, _, id) => ({ snapshot: await st(c).balances.archiveSnapshot(id, true), removed: true }));
route(balancesRoutes, "post", "/balances/:id/restore", {}, async (c, _, id) => ({ snapshot: await st(c).balances.archiveSnapshot(id, false), removed: false }));

/**
 * POST /api/balances/owed  body: { banks: [{ bank, owed, missed?: { name, category } }], date? }
 * What you still owe each bank in all, as a number above 0. `missed` books what you owe beyond what tally expected as spent.
 */
route(balancesRoutes, "post", "/balances/owed", { body: readOwed }, async (c, { banks, date }) => {
  const saved = [];
  for (const b of banks) saved.push(await st(c).balances.owe({ ...b, date }));
  return { saved };
});

/** POST /api/balances/owed/undo  body: { saved } as the save answered: takes those numbers back, and what they booked as spent. */
route(balancesRoutes, "post", "/balances/owed/undo", { body: readSaved }, async (c, { snapshots, missed }) => {
  const owed = new Set((await st(c).accounts.list()).filter((a) => a.kind === "owed").map((a) => a.name));
  for (const id of missed) if (!owed.has((await st(c).rows.get(id))?.account ?? "")) throw new HTTPException(400, { message: "that was not booked with what you owe" });
  if (missed.length) await st(c).rows.remove(missed);
  for (const id of snapshots) await st(c).balances.archiveSnapshot(id, true);
  return { removed: snapshots.length };
});

/** POST /api/balances/paid-to  body: { ids, bank }: which bank these repayments paid; null: none. Undo: DELETE /api/places/:batch. */
route(balancesRoutes, "post", "/balances/paid-to", {
  body: (b) => (Array.isArray(b?.ids) && b.ids.length && b.ids.every((x: unknown) => typeof x === "string") && (b.bank === null || typeof b.bank === "string") ? { ids: b.ids as string[], bank: b.bank as string | null } : "body must be { ids, bank }"),
}, async (c, { ids, bank }) => st(c).balances.paidTo(ids, bank));

function readSaved(b: any): { snapshots: string[]; missed: string[] } | string {
  const ok = Array.isArray(b?.saved) && b.saved.length && b.saved.length <= 50 && b.saved.every((x: any) => typeof x?.snapshot?.id === "string" && (x.missed === null || typeof x.missed === "string"));
  return ok ? { snapshots: b.saved.map((x: any) => x.snapshot.id), missed: b.saved.flatMap((x: any) => x.missed ?? []) } : "body must be { saved }, as the save answered";
}

interface Owed {
  banks: { bank: string; owed: number; missed?: { name: string; category: string } }[];
  date?: string;
}
function readOwed(b: any): Owed | string {
  const text = (s: unknown) => typeof s === "string" && !!s.trim() && s.length <= 100;
  const ok = (x: any) => text(x?.bank) && typeof x.owed === "number" && Number.isFinite(x.owed) && Math.abs(x.owed) <= 1e9 && (x.missed === undefined || (text(x.missed?.name) && text(x.missed?.category)));
  if (!Array.isArray(b?.banks) || !b.banks.length || b.banks.length > 50 || !b.banks.every(ok)) return "banks must be a list of { bank, owed }, owed a number";
  if (b.date !== undefined && !isDay(b.date)) return "date must be a day that exists, as YYYY-MM-DD";
  return { banks: b.banks.map((x: any) => ({ bank: x.bank.trim(), owed: x.owed, ...(x.missed ? { missed: { name: x.missed.name.trim(), category: x.missed.category } } : {}) })), ...(b.date ? { date: b.date } : {}) };
}
