import { categorize, type Know } from "./rules";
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
  amountEur: number | null;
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
    (r) => (isTransfer(r) || r.settlement) && r.amountEur !== null && r.amountEur !== 0,
  );
  const outs = transfers.filter((r) => r.amountEur! < 0);
  const ins = transfers.filter((r) => r.amountEur! > 0);

  // Every possible pair, best (closest in time) first.
  const candidates: { o: MatchRow; i: MatchRow; gap: number }[] = [];
  for (const o of outs)
    for (const i of ins) {
      if (o.account === i.account) continue;
      if (Math.abs(o.amountEur! + i.amountEur!) > 0.005) continue;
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
    if (used.has(r.id) || r.amountEur! >= 0 || r.settlement || !know) continue;
    const asRaw = { account: r.account ?? "", amount: r.amountEur!, bankType: "", name: r.name, notes: "", currency: "EUR" };
    // "Names you" means the row goes to an account in your name (toSelf), as transfer matching worked it out.
    const who = { me: { test: () => !!r.toSelf }, partner: know.partner };
    const rule = know.unpaired.find((u) => matches(u.when, asRaw, who, isJoint(r.account, know.accounts)));
    if (!rule?.then.to) continue;
    savings.push({ id: r.id, to: rule.then.to });
    used.add(r.id);
  }

  const unmatched = transfers
    .filter((r) => !used.has(r.id))
    .filter((r) => !(isJoint(r.account, know?.accounts ?? []) && r.amountEur! > 0))
    // A settlement is already counted as a joint expense; missing its other side is fine
    // when that side (e.g. your partner's account) is not imported.
    .filter((r) => !r.settlement)
    .map((r) => r.id);

  return { pairs, savings, unmatched, paybacks };
}

export interface TransferFix {
  id: string;
  kind: Kind;
  category: string | null;
  note: string;
}

/**
 * Transfers that can't have another side in the ledger, decided before matching:
 *  - money between you and the joint account in months before the joint statement
 *    was imported (`jointFrom`): what you put in is your household spending, what
 *    came back is a payback;
 *  - old Wise card lines ("Wise: You -> Netflix") that carry your own name but are
 *    purchases.
 */
export function earlyTransferFixes(rows: MatchRow[], know: Know, jointFrom: string | null): TransferFix[] {
  const fixes: TransferFix[] = [];
  for (const r of rows) {
    if (!isTransfer(r) || r.amountEur === null || isJoint(r.account, know.accounts)) continue;
    const wise = r.name.match(/^Wise: .*? -> ([^|]+)/);
    if (wise && !know.me.test(wise[1])) {
      fixes.push({ id: r.id, kind: "Spend", category: categorize(wise[1].trim(), know), note: "Card payment through Wise" });
      continue;
    }
    const joint = know.me.test(r.name) && know.partner.test(r.name);
    if (joint && (!jointFrom || r.date < jointFrom))
      fixes.push(
        r.amountEur < 0
          ? {
              id: r.id,
              kind: "Spend",
              category: categorize(r.name, know) ?? know.tags?.answers?.["other-spend"] ?? null,
              note: "Your money into the joint account (its statement for this month isn't imported)",
            }
          : { id: r.id, kind: "Move", category: know.tags?.answers?.move ?? null, note: "Back from the joint account (its statement for this month isn't imported)" },
      );
  }
  return fixes;
}

// ---------- Transfer matching over rows already in the ledger ----------

/** A ledger row as transfer matching sees it, with what is already linked. */
export type MatchCandidate = MatchRow & { linked: boolean; reviewed: boolean; linkedTo: string[] };

/**
 * What transfer matching would change, from the rows alone (any store).
 * `jointFrom` is the first month of joint-account rows (earlier joint transfers are fixed differently).
 */
export function planMatch(all: MatchCandidate[], jointFrom: string | null, know?: Know) {
  let rows = all;
  // Rows that can't be transfers in this ledger (see earlyTransferFixes).
  let fixes: ReturnType<typeof earlyTransferFixes> = [];
  if (know) {
    fixes = earlyTransferFixes(rows.filter((r) => !r.linked), know, jointFrom);
    const fixed = new Set(fixes.map((f) => f.id));
    rows = rows.filter((r) => !fixed.has(r.id));
    // Your own name alone (not the joint account) means an account of yours.
    for (const r of rows) if (!r.toSelf && know.me.test(r.name) && !know.partner.test(r.name)) r.toSelf = true;
  }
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
    return `${r.date} ${r.account} ${r.amountEur} ${r.name}`;
  };
  const summary = {
    fixed: fixes.map((f) => `${f.kind} ${f.category ?? ""}: ${f.id}`),
    checked: open.length,
    alreadyLinked: rows.length - open.length,
    linkedPairs: pairs.length,
    savings: savings.map((x) => `${name(x.id)} -> ${x.to}`),
    flagged: toFlag.length,
    paybacks: paybacks.map(name),
    unmatched: unmatched.map(name),
  };
  return { fixes, pairs, savings, toFlag, paybacks, summary };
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
      amountEur: t.amountEur,
      kind: t.kind,
      to: t.to ?? null,
      name: t.bankName ?? t.name,
      settlement: t.about === "settlement",
      linked: pairedTo.has(t.id) || paired.has(t.id),
      linkedTo: pairedTo.has(t.id) ? [pairedTo.get(t.id)!] : [],
      reviewed: t.needsReview,
    }));
  const joint = new Set(know.accounts.filter((a) => a.joint).map((a) => a.name));
  const first = l.rows.filter((t) => joint.has(t.account ?? "")).map((t) => t.date).sort()[0];
  const plan = planMatch(cands, first ? `${first.slice(0, 7)}-01` : null, know);
  const byId = new Map(l.rows.map((t) => [t.id, t]));
  const changes: Change[][] = [];
  const dec = (id: string, next: Record<string, unknown>, reason: string) => changes.push(setRow(l, byId.get(id)!, next, "transfer", { batch: ctx.id(), confidence: 1, reason }));
  for (const fx of plan.fixes) dec(fx.id, { kind: fx.kind, to: null, review: null, ...(fx.category ? { category: fx.category } : {}), notes: fx.note }, fx.note);
  for (const [out, inn] of plan.pairs) dec(out, { transfer: inn }, "Same amount into your other account");
  for (const { id, to } of plan.savings) dec(id, { kind: "Move", to, review: null, notes: `To ${to} (no matching transfer found)` }, `To ${to}: no matching transfer found`);
  for (const id of plan.toFlag) changes.push(setRow(l, byId.get(id)!, { review: true }, "transfer"));
  for (const id of plan.paybacks) dec(id, { kind: "Spend", to: null, category: know.tags?.answers?.payback ?? null, notes: PAYBACK_NOTE }, PAYBACK_NOTE);
  return { summary: plan.summary, changes };
}
