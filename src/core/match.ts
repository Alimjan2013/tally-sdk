import type { Know } from "./rules";
import { matches } from "./rule-engine";
import { isJoint } from "./accounts";
import { isTransfer } from "./report";
import type { Account, Kind } from "./types";
import { knowFrom } from "./know";
import { setRow } from "./row-change";
import type { StepContext } from "./steps/context";
import type { Change } from "./store";
import type { Loaded } from "./view";

/** The fields matching needs; works for parsed rows and for rows read back from the ledger. */
export interface MatchRow {
  id: string;
  account: Account | null;
  date: string; // YYYY-MM-DD
  amountHome: number | null;
  kind: Kind | null;
  /** Move only: where the money went, when not another row (see isTransfer in report.ts). */
  to?: string | null;
  name: string;
  /** Joint account paying back a shared purchase: an expense, but its other side is an own-account inflow. */
  settlement?: boolean;
  /** Transfer to an account in your own name (not the joint account). */
  toSelf?: boolean;
}

export interface MatchResult {
  /** [outgoing id, incoming id] */
  pairs: [string, string][];
  /** Outgoing transfers with no pair that go to a savings/investment account you don't import. */
  savings: { id: string; to: string }[];
  /** Transfers with no other side found that deserve a look. */
  unmatched: string[];
  /**
   * Incoming ids that pair with a joint-account settlement (case b): you paid a shared
   * purchase personally and took the money back from the joint account. The joint side
   * is already a 50% expense, so this side is a payback (Spend, money in), not a transfer.
   */
  paybacks: string[];
}

const DAY = 86_400_000;
const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY;

/**
 * Pairs own-account transfers: money out of one account and the same amount into a
 * different account within `windowDays`. Closest dates win.
 *
 * Money arriving in the joint account without a pair is your partner's contribution,
 * so it is never flagged.
 */
export function matchTransfers(rows: MatchRow[], know?: Pick<Know, "unpaired" | "me" | "partner" | "accounts">, windowDays = 4): MatchResult {
  const transfers = rows.filter(
    (r) => (isTransfer(r) || r.settlement) && r.amountHome !== null && r.amountHome !== 0,
  );
  const outs = transfers.filter((r) => r.amountHome! < 0);
  const ins = transfers.filter((r) => r.amountHome! > 0);

  // Every possible pair, best (closest in time) first.
  const candidates: { o: MatchRow; i: MatchRow; gap: number }[] = [];
  for (const o of outs)
    for (const i of ins) {
      if (o.account === i.account) continue;
      if (Math.abs(o.amountHome! + i.amountHome!) > 0.005) continue;
      const gap = days(o.date, i.date);
      if (gap <= windowDays) candidates.push({ o, i, gap });
    }
  candidates.sort((a, b) => a.gap - b.gap || a.o.date.localeCompare(b.o.date));

  const used = new Set<string>();
  const pairs: [string, string][] = [];
  const paybacks: string[] = [];
  for (const { o, i } of candidates) {
    if (used.has(o.id) || used.has(i.id)) continue;
    used.add(o.id);
    used.add(i.id);
    pairs.push([o.id, i.id]);
    if (o.settlement && isTransfer(i)) paybacks.push(i.id);
  }

  // No other side found: your "unpaired" rules say where unimported own money went.
  const savings: MatchResult["savings"] = [];
  for (const r of transfers) {
    if (used.has(r.id) || r.amountHome! >= 0 || r.settlement || !know) continue;
    const asRaw = { account: r.account ?? "", amount: r.amountHome!, bankType: "", name: r.name, notes: "", currency: "" }; // "": the home currency
    // "Names you" means the row goes to an account in your name (toSelf), as transfer matching worked it out.
    const who = { me: { test: () => !!r.toSelf }, partner: know.partner };
    const rule = know.unpaired.find((u) => matches(u.when, asRaw, who, isJoint(r.account, know.accounts)));
    if (!rule?.then.to) continue;
    savings.push({ id: r.id, to: rule.then.to });
    used.add(r.id);
  }

  const unmatched = transfers
    .filter((r) => !used.has(r.id))
    .filter((r) => !(isJoint(r.account, know?.accounts ?? []) && r.amountHome! > 0))
    // A settlement is already counted as a joint expense; missing its other side is fine
    // when that side (e.g. your partner's account) is not imported.
    .filter((r) => !r.settlement)
    .map((r) => r.id);

  return { pairs, savings, unmatched, paybacks };
}

// ---------- Transfer matching over rows already in the ledger ----------

/** A ledger row as transfer matching sees it, with what is already linked. */
export type MatchCandidate = MatchRow & { linked: boolean; reviewed: boolean; linkedTo: string[] };

/**
 * What transfer matching would change, from the rows alone (any store).
 */
export function planMatch(rows: MatchCandidate[], know?: Know) {
  // Your own name alone (not the joint account) means an account of yours.
  if (know) for (const r of rows) if (!r.toSelf && know.me.test(r.name) && !know.partner.test(r.name)) r.toSelf = true;
  const open = rows.filter((r) => !r.linked);
  const { pairs, savings, unmatched, paybacks } = matchTransfers(open, know);
  const toFlag = unmatched.filter((id) => !open.find((r) => r.id === id)!.reviewed);
  // Settlements linked earlier whose other side is still counted as a plain transfer.
  const norm = (id: string) => id.replace(/-/g, "");
  for (const r of rows)
    if (r.settlement)
      for (const to of r.linkedTo) {
        const other = rows.find((x) => norm(x.id) === norm(to));
        if (other && isTransfer(other) && !paybacks.includes(other.id)) paybacks.push(other.id);
      }
  const name = (id: string) => {
    const r = rows.find((x) => x.id === id)!;
    return `${r.date} ${r.account} ${r.amountHome} ${r.name}`;
  };
  const summary = {
    checked: open.length,
    alreadyLinked: rows.length - open.length,
    linkedPairs: pairs.length,
    savings: savings.map((x) => `${name(x.id)} -> ${x.to}`),
    flagged: toFlag.length,
    paybacks: paybacks.map(name),
    unmatched: unmatched.map(name),
  };
  return { pairs, savings, toFlag, paybacks, summary };
}

export const PAYBACK_NOTE = "Paid back from the joint account for a shared purchase";

/**
 * The transfers step: pairs the two sides of a move between your accounts (rows from `from` on), files
 * savings with no other side, flags what has no match, and fixes joint paybacks. Each change is one decision.
 */
export function transfersStep(l: Loaded, ctx: Pick<StepContext, "id"> & { from: string }) {
  const know = knowFrom(l.things);
  const pairedTo = new Map<string, string>();
  for (const t of l.rows) {
    const to = l.current("fact", t.id, "transfer")?.value;
    if (to) pairedTo.set(t.id, to);
  }
  const paired = new Set(pairedTo.values());
  const cands: MatchCandidate[] = l.rows
    .filter((t) => t.date >= ctx.from && ((t.kind === "Move" && !t.to) || t.about === "settlement"))
    .map((t) => ({
      id: t.id,
      account: t.account,
      date: t.date,
      amountHome: t.amountHome,
      kind: t.kind,
      to: t.to ?? null,
      name: t.bankName ?? t.name,
      settlement: t.about === "settlement",
      linked: pairedTo.has(t.id) || paired.has(t.id),
      linkedTo: pairedTo.has(t.id) ? [pairedTo.get(t.id)!] : [],
      reviewed: t.needsReview,
    }));
  const plan = planMatch(cands, know);
  const byId = new Map(l.rows.map((t) => [t.id, t]));
  const changes: Change[][] = [];
  const dec = (id: string, next: Record<string, unknown>, reason: string) => changes.push(setRow(l, byId.get(id)!, next, "transfer", { batch: ctx.id(), confidence: 1, reason }));
  for (const [out, inn] of plan.pairs) dec(out, { transfer: inn }, "Same amount into your other account");
  for (const { id, to } of plan.savings) dec(id, { kind: "Move", to, review: null, notes: `To ${to} (no matching transfer found)` }, `To ${to}: no matching transfer found`);
  for (const id of plan.toFlag) changes.push(setRow(l, byId.get(id)!, { review: true }, "transfer"));
  for (const id of plan.paybacks) dec(id, { kind: "Spend", to: null, category: know.tags?.answers?.payback ?? null, notes: PAYBACK_NOTE }, PAYBACK_NOTE);
  return { summary: plan.summary, changes };
}
