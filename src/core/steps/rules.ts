/**
 * The rules step: every bank line nobody has decided yet gets what your rules say, as one decision of "rule"
 * (or only a guess, needing review, when no rule was sure). A line your rules say is not yours is left out.
 * A line still waiting for review because no rule was sure is looked at again, so a rule you add later reaches
 * it too; what you or another step said about a line is never touched.
 *
 * A line in another currency with no value in yours yet would count as 0, so it waits for review with a note
 * saying so. Once its value is known (core/fx.ts, or you give it), your rules decide it like any other.
 *
 * Money back from a shop you never paid from that account waits too (steps/refunds.ts).
 */
import { knowFrom } from "../know";
import { merchantRulesOf } from "../merchant-rules";
import { currentOf, type Core } from "../project";
import { decideBankRow, rawOf } from "../rules";
import { homeCurrency } from "../currency";
import { isExchange, isTransfer, merchantKey } from "../report";
import type { Change } from "../store";
import type { StepContext } from "./context";
import { decidedRow } from "./decided-row";
import { refundCheck } from "./refunds";

export function rulesStep(core: Core, ctx: Pick<StepContext, "id">) {
  const current = currentOf(core.judgments);
  const know = knowFrom(core.things);
  // A rule saved under an older form of its merchant's key ("to kodit") still finds it; the newest rule wins.
  const merchant = merchantRulesOf({ core, current })
    .sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""))
    .map((m) => ({ ...m, merchant: merchantKey(m.merchant) || m.merchant }));
  const cats = new Set(core.things.filter((t) => t.type === "category").map((t) => t.name));
  const home = homeCurrency(core.things);
  /** Only the rules' own unsure guess: kind and review are theirs, and nobody said anything after. */
  const waiting = (id: string) =>
    !!current("fact", id, "review")?.value && ["kind", "review"].every((x) => current("fact", id, x)!.by === "rule") && ["category", "to", "share", "shared"].every((x) => (current("fact", id, x)?.by ?? "rule") === "rule");
  const open = core.facts.filter((f) => f.type === "bank" && !current("fact", f.id, "ignore") && (!current("fact", f.id, "kind") || waiting(f.id)));
  const eurOf = (id: string) => current("fact", id, "eur")?.value as number | null | undefined;
  const checked = refundCheck(core, core.facts.filter((f) => f.type === "bank" && !current("fact", f.id, "ignore")), eurOf);
  const summary = { decided: 0, skipped: 0, byRules: 0, needsReview: 0 };
  const changes: Change[][] = [];
  for (const f of open) {
    const d = decideBankRow(rawOf(f, eurOf(f.id)), know, merchant);
    if ("skip" in d) {
      summary.skipped++;
      changes.push([{ op: "judge", judgment: { of: f.id, field: "ignore", value: true, by: "rule", batch: ctx.id(), confidence: 1, reason: d.reason } }]);
      continue;
    }
    const again = !!current("fact", f.id, "kind");
    const r = d.sign === 1 ? checked(f, d.row) : d.row;
    if (r.amountHome === null && !isTransfer(r) && !isExchange(r)) {
      r.needsReview = true;
      r.notes = [r.notes, `No ${home} value for this ${r.currency} line: give its ${home} amount to count it`].filter(Boolean).join(" · ");
    }
    if (again) {
      const notes = current("fact", f.id, "notes");
      const own = !notes || notes.by === "rule";
      // Money with a person or a shop's: a rule you have now may know which.
      const about = (r.about ?? null) !== (current("fact", f.id, "about")?.value ?? null);
      const newNotes = (r.notes ?? null) !== (notes?.value ?? null) && own;
      if (r.needsReview) {
        const said: [string, unknown][] = [...(newNotes ? ([["notes", r.notes ?? null]] as [string, unknown][]) : []), ...(about ? ([["about", r.about ?? null]] as [string, unknown][]) : [])];
        if (said.length) changes.push(said.map(([field, value]): Change => ({ op: "judge", judgment: { of: f.id, field, value, by: "rule" } })));
        continue;
      }
      const batch = ctx.id();
      const said = decidedRow(f.id, "rule", { ...r, notes: undefined, sign: d.sign }, cats, () => batch);
      const clear: [string, unknown][] = [["review", null], ["to", r.to ?? null], ...(about && !r.about ? ([["about", null]] as [string, unknown][]) : []), ...(newNotes ? ([["notes", r.notes ?? null]] as [string, unknown][]) : [])];
      changes.push([...said, ...clear.map(([field, value]): Change => ({ op: "judge", judgment: { of: f.id, field, value, by: "rule", batch, confidence: 1 } }))]);
      summary.decided++;
      if (r.byRule) summary.byRules++;
      continue;
    }
    summary.decided++;
    if (r.byRule) summary.byRules++;
    if (r.needsReview) summary.needsReview++;
    changes.push(decidedRow(f.id, "rule", { ...r, sign: d.sign }, cats, ctx.id));
  }
  return { summary, changes };
}
