import { Hono } from "hono";
import { validateRule } from "../../core/merchant-rules";
import { st, type AppType } from "../context";
import type { CategoryRole } from "../../core/ops/settings";
import { route } from "../route";
import { view } from "../reads";

export const rulesRoutes = new Hono<AppType>();

// ---------- Merchant rules ----------

/** GET /api/rules -> the merchant rules applied at import. */
rulesRoutes.get("/rules", async (c) => c.json(await view(st(c), "rules")));

/** POST /api/rules {merchant, kind, category, share?} -> adds (or replaces) the rule for that merchant (undo: POST /decisions/:batch/undo). */
route(rulesRoutes, "post", "/rules", { body: validateRule }, async (c, input) => {
  const { batch, ...rule } = await st(c).rules.save(input);
  return { rule, batch };
});

/** DELETE /api/rules/:id -> stops applying the rule (undo: POST /decisions/:batch/undo). */
route(rulesRoutes, "delete", "/rules/:id", {}, async (c, _in, id) => {
  const done = await st(c).rules.delete(id);
  return { ok: true, batch: done?.batch ?? null };
});

/** POST /api/rules/decline {merchant} -> no rule for this shop, and don't ask again (undo: POST /decisions/:batch/undo). */
route(rulesRoutes, "post", "/rules/decline", {
  body: (b: any) => {
    const merchant = typeof b?.merchant === "string" ? b.merchant.trim() : "";
    return merchant && merchant.length <= 200 ? { merchant } : "merchant must be a shop name";
  },
}, (c, { merchant }) => st(c).rules.decline(merchant));

// ---------- Rules you told tally (rule things) ----------

/** GET /api/rule-items -> every rule, in its list's order, with what it does in words. */
rulesRoutes.get("/rule-items", async (c) => c.json(await view(st(c), "rule-items")));

function validateRuleItem(b: any): { on?: boolean; move?: "up" | "down"; words?: string[] } | string {
  const out: { on?: boolean; move?: "up" | "down"; words?: string[] } = {};
  if ("on" in (b ?? {})) { if (typeof b.on !== "boolean") return "on must be true or false"; out.on = b.on; }
  if ("move" in (b ?? {})) { if (b.move !== "up" && b.move !== "down") return "move must be up or down"; out.move = b.move; }
  if ("words" in (b ?? {})) {
    if (!Array.isArray(b.words) || b.words.length > 500 || b.words.some((w: unknown) => typeof w !== "string" || w.length > 200)) return "words must be a list of texts";
    if ("move" in b) return "say words or move, not both";
    out.words = b.words;
  }
  return Object.keys(out).length ? out : "say on, move or words";
}

/** PATCH /api/rule-items/:id {on?, move?, words?} -> turns a rule on or off, moves it one place in its list, or gives a category or savings rule other words. New lines are decided by the new order. */
route(rulesRoutes, "patch", "/rule-items/:id", { body: validateRuleItem }, async (c, set, id) => {
  const rule = await st(c).rules.setItem(id, set);
  return rule ? { rule } : c.json({ error: "no such rule" }, 404);
});

/** POST /api/rule-items/:id/move-word {word, category} -> gives one word of a category rule another category. `made` is the rule it stands in now. */
route(rulesRoutes, "post", "/rule-items/:id/move-word", {
  body: (b: any) => (typeof b?.word === "string" && b.word.length <= 200 && typeof b.category === "string" && b.category.trim() && b.category.length <= 100 && !b.category.includes(",") ? { word: b.word as string, category: b.category as string } : "Choose a category."),
}, async (c, { word, category }, id) => (await st(c).rules.moveWord(id, word, category)) ?? c.json({ error: "no such rule" }, 404));

const ANSWERS = ["gift", "gift-in", "refund", "payback", "move", "other-spend"] as const;
function validateCategory(b: any): { name: string; set: CategoryRole } | string {
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 100) return "name must be a category name";
  const set: CategoryRole = {};
  for (const k of ["apart", "everyday", "fixed"] as const) if (k in (b ?? {})) { if (typeof b[k] !== "boolean") return `${k} must be true or false`; set[k] = b[k]; }
  if ("answer" in (b ?? {})) { if (b.answer !== null && !ANSWERS.includes(b.answer)) return `answer must be one of ${ANSWERS.join(", ")}, or null`; set.answer = b.answer; }
  return { name, set };
}

/** POST /api/categories/rename {from, to} -> renames a category everywhere, or merges it into `to` (undo: the returned batch). */
route(rulesRoutes, "post", "/categories/rename", {
  body: (b: any) => {
    const from = typeof b?.from === "string" ? b.from.trim() : "";
    const to = typeof b?.to === "string" ? b.to.trim() : "";
    if (!from || !to || from.length > 100 || to.length > 100 || to.includes(",")) return "from and to must be category names";
    return { from, to };
  },
}, async (c, { from, to }) => {
  const done = await st(c).categories.rename(from, to);
  return { ...done, tags: (await st(c).know()).tags };
});

/** POST /api/categories {name, apart?, everyday?, fixed?, answer?} -> sets what a category is to you (see CategoryTags in core/report.ts). */
route(rulesRoutes, "post", "/categories", { body: validateCategory }, async (c, { name, set }) => {
  await st(c).categories.save(name, set);
  return { tags: (await st(c).know()).tags };
});
