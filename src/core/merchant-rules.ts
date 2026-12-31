/**
 * Merchant rules you made on the Review page ("From now on, Lidl is Groceries").
 * Each is a "rule" judgment on the merchant; the pipeline's rules step uses them (core/rules.ts
 * decideBankRow) so the same shop stops coming back to the Inbox every month.
 */
import { KINDS } from "./ledger";
import { merchantKey, sameMerchantKey } from "./report";
import type { Kind } from "./types";
import type { Judgment, Maker, SubjectType } from "./project";

export interface MerchantRule {
  id: string;
  /** Merchant key as merchantKey() reads it, e.g. "prisma". */
  merchant: string;
  kind: Kind;
  category: string | null;
  /** Move only: where the money goes (a savings account, "person"); see isSaving in report.ts. */
  to?: string | null;
  /** Your share (0–1), or null to keep what the importer decides (0.5 on the joint account). */
  share: number | null;
  created?: string;
  /** "you" made it, or tally "learned" it from your answers (it did so by itself before v0.26). */
  source?: "you" | "learned";
}

/** A rule to ask the user about: `rules.save` takes it as it is. `times`: how often they filed this shop so. */
export type RuleOffer = Omit<MerchantRule, "id" | "created" | "source"> & { times: number };

export function validateRule(body: any): Omit<MerchantRule, "id"> | string {
  if (body == null || typeof body !== "object") return "body must be a JSON object";
  const merchant = typeof body.merchant === "string" ? merchantKey(body.merchant) : "";
  if (!merchant || merchant.length > 80) return "merchant must be a shop name";
  if (!KINDS.includes(body.kind)) return `kind must be one of ${KINDS.join(", ")}`;
  const category = body.category ?? null;
  if (category !== null && (typeof category !== "string" || !category.trim() || category.length > 100 || category.includes(",")))
    return "category must be a short string without commas, or null";
  const share = body.share ?? null;
  if (share !== null && (typeof share !== "number" || !(share >= 0 && share <= 1))) return "share must be a number from 0 to 1, or null";
  const to = body.kind === "Move" ? (body.to ?? null) : null;
  if (to !== null && (typeof to !== "string" || !to.trim() || to.length > 100)) return "to must be an account name, \"person\", or null";
  return { merchant, kind: body.kind, category: category ? category.trim() : null, ...(to ? { to: to.trim() } : {}), share };
}

/** A rule for "kiosk" covers "kiosk corner", but a rule for "kiosk corner" doesn't cover plain "kiosk"; "uber" doesn't cover "uber eats". */
export const ruleCovers = (merchant: string, key: string) => key.length >= merchant.length && sameMerchantKey(merchant, key);

/** The rule for this bank line's merchant, if any. Longer (more specific) merchant keys win. */
export function ruleFor<R extends { merchant: string }>(name: string, rules: R[]): R | null {
  const key = merchantKey(name);
  if (!key) return null;
  return rules.filter((r) => ruleCovers(r.merchant, key)).sort((a, b) => b.merchant.length - a.merchant.length)[0] ?? null;
}

/** Whether you said no to a rule for this shop, or removed the one it had: then it isn't asked again. */
export const declinedRule = (l: { core: { judgments: Judgment[] }; current(type: SubjectType, id: string, field: string): Judgment | undefined }, merchant: string): boolean =>
  l.core.judgments.some((j) => {
    if (j.subjectType !== "merchant" || j.field !== "rule" || !ruleCovers(j.subjectId, merchant)) return false;
    const now = l.current("merchant", j.subjectId, "rule");
    return !!now && now.value == null;
  });

/** Your merchant rules as they stand: the newest live "rule" judgment of each merchant. */
export function merchantRulesOf(l: { core: { judgments: Judgment[] }; current(type: SubjectType, id: string, field: string): Judgment | undefined }): MerchantRule[] {
  const merchants = new Set(l.core.judgments.filter((j) => j.subjectType === "merchant" && j.field === "rule").map((j) => j.subjectId));
  return [...merchants]
    .map((m) => l.current("merchant", m, "rule"))
    .filter((j): j is Judgment => !!j && j.value != null)
    .map(ruleOf)
    .sort((a, b) => a.merchant.localeCompare(b.merchant));
}

const ruleOf = (j: { id: string; subjectId: string; value: any; created: string; by: Maker }): MerchantRule => ({
  id: j.value.id ?? j.id,
  merchant: j.subjectId,
  kind: j.value.kind,
  category: j.value.category ?? null,
  ...(j.value.to ? { to: j.value.to } : {}),
  share: j.value.share ?? null,
  created: j.created,
  source: j.by === "history" ? "learned" : "you",
});
