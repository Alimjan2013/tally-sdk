/**
 * The rules step: every bank line nobody has decided yet gets what your rules say, as one decision of "rule"
 * (or only a guess, needing review, when no rule was sure). A line your rules say is not yours is left out.
 */
import { knowFrom } from "../know";
import { merchantRulesOf } from "../merchant-rules";
import { currentOf, type Core } from "../project";
import { decideBankRow, rawOf } from "../rules";
import type { Change } from "../store";
import type { StepContext } from "./context";
import { decidedRow } from "./decided-row";

export function rulesStep(core: Core, ctx: Pick<StepContext, "id">) {
  const current = currentOf(core.judgments);
  const know = knowFrom(core.things);
  const merchant = merchantRulesOf({ core, current });
  const cats = new Set(core.things.filter((t) => t.type === "category").map((t) => t.name));
  const open = core.facts.filter((f) => f.type === "bank" && !current("fact", f.id, "kind") && !current("fact", f.id, "ignore"));
  const summary = { decided: 0, skipped: 0, byRules: 0, needsReview: 0 };
  const changes: Change[][] = [];
  for (const f of open) {
    const d = decideBankRow(rawOf(f, current("fact", f.id, "eur")?.value), know, merchant);
    if ("skip" in d) {
      summary.skipped++;
      changes.push([{ op: "judge", judgment: { of: f.id, field: "ignore", value: true, by: "rule", batch: ctx.id(), confidence: 1, reason: d.reason } }]);
      continue;
    }
    const r = d.row;
    summary.decided++;
    if (r.byRule) summary.byRules++;
    if (r.needsReview) summary.needsReview++;
    changes.push(decidedRow(f.id, "rule", { ...r, sign: d.sign }, cats, ctx.id));
  }
  return { summary, changes };
}
