/** What people owe you, on the database: splits, repayments, manual entries (see core/debts.ts). */
import { answerOn } from "../places/read";
import { countedRows } from "../places/counted";
import { r2, toCents as cents } from "../util";
import { withPeople } from "../everyone";
import type { Ledger, Loaded } from "../view";
import { judgeFields, undoBatch, undoJudgment } from "../view";
import { setRow } from "../row-change";
import { PERSON } from "../types";
import { debtJudgment, entriesOn, splitOf, splitParts, type Debt, type DebtKind, type SplitInput } from "../debts";
import type { Change } from "../store";
import { type Txn } from "../report";
import { isJoint } from "../accounts";
import { ownShare } from "../joint";
import { accountsFrom } from "../know";
import { inSharedEvent } from "../steps/groups";

const IN_EVENT = "That row is part of a shared event; take it out of the event first.";

export function debtOps(io: Ledger) {
  async function listDebts(): Promise<Debt[]> {
    return [...(await io.load()).debts].sort((a, b) => b.date.localeCompare(a.date));
  }

  /**
   * What splitting a row writes: the others' parts as debts and your part as the row's share, always together.
   * The whole bill is split, on a joint account too: there `myWeight` is the two of you together (a partner given
   * in `people` is counted into it, not made to owe), and your share is your half of what is left for you two.
   * Money back on a cost you split (a refund) is split the same way: they owe you less.
   */
  function splitChanges(l: Loaded, txnId: string, input: SplitInput): { share: number; parts: ReturnType<typeof splitParts>["parts"]; changes: Change[] } {
    const t = l.rows.find((r) => r.id === txnId);
    if (!t) throw new Error("No such row.");
    const now = countedRows(l).find((r) => r.id === txnId)!;
    if (now.kind !== "Spend" || !t.amountHome) throw new Error("Only a cost you paid, or money back on one, can be split.");
    if (t.amountHome > 0 && t.needsReview) throw new Error("Say what this money in is first, then split it.");
    if (inSharedEvent(l, txnId)) throw new Error(IN_EVENT);
    if (input.people.some((x) => !l.people.some((p) => p.id === x.personId))) throw new Error("No such person.");
    if (new Set(input.people.map((x) => x.personId)).size < input.people.length) throw new Error("Someone is in this split twice; give each person one weight.");
    if (entriesOn(l, txnId, ["lent", "forgiven"]).length) throw new Error("Part of that row was money you laid out for someone; undo what they kept first.");
    const own = ownShare(l, t);
    if (!own && input.people.length) throw new Error("This payment was your partner's, so nobody owes you a part of it.");
    const { others, ours } = household(l, t, own, input);
    const { parts, mine } = others.length ? splitParts(-t.amountHome, others, ours) : { parts: [], mine: null };
    if (input.share !== undefined && !(input.share >= 0 && input.share <= 1)) throw new Error("share must be a number from 0 to 1.");
    const share = mine === null ? (input.share ?? own) : (mine * own) / -t.amountHome + 0;
    return {
      share,
      parts,
      changes: [
        ...entriesOn(l, txnId, ["split"]).map((j) => undoJudgment(j.id)),
        ...parts.map((p) => debtJudgment(p.personId, { kind: "split", amount: p.amount, weight: p.weight, txn: txnId }, "you")),
        ...setRow(l, t, { share }, "you"),
        // Splitting it says it is a cost: that replaces what you answered about the payment before.
        ...(answerOn(l, txnId) ? judgeFields({ id: txnId, by: "you" }, { kind: "Spend", category: now.category, to: null }) : []),
      ],
    };
  }

  /** On a joint account your partner paid too: their weight goes with yours. */
  function household(l: Loaded, t: Txn, own: number, { people, myWeight }: SplitInput) {
    const partner = new Set(isJoint(t.account, accountsFrom(l.things)) && own < 1 ? l.people.filter((p) => p.relation === "partner").map((p) => p.id) : []);
    return { others: people.filter((p) => !partner.has(p.personId)), ours: myWeight + people.reduce((s, p) => s + (partner.has(p.personId) ? p.weight : 0), 0) };
  }

  /**
   * Split a cost you paid with these people. Replaces any split the row had; an empty list makes the
   * row all yours again (your half, on a joint account). The row's share becomes your part, so your totals
   * show only what it cost you. `before` is what it was: split the row with that to undo it.
   */
  async function splitRow(txnId: string, input: SplitInput) {
    const l = await withPeople(io, input.people.map((x) => x.personId));
    const { share, parts, changes } = splitChanges(l, txnId, input);
    const before = splitNow(l, txnId);
    await io.write(changes);
    return { share, parts, before };
  }

  /** The split (or share) a row has now, as what `splitRow` takes to put it back. */
  function splitNow(l: Loaded, txnId: string): SplitInput {
    const was = splitOf(l, txnId);
    return was
      ? { people: was.people.map(({ personId, weight }) => ({ personId, weight })), myWeight: was.myWeight }
      : { people: [], myWeight: 1, share: l.rows.find((r) => r.id === txnId)!.share };
  }

  /**
   * Say a row is money between you and this person (they paid you back, you lent or paid them).
   * The row becomes a Move with that person (counts 0) and moves their balance by the row's amount.
   * One decision: taking the entry back puts the row back as it was.
   */
  async function assignRow(txnId: string, personId: string) {
    const l = await withPeople(io, [personId]);
    if (inSharedEvent(l, txnId)) throw new Error(IN_EVENT);
    const t = l.rows.find((r) => r.id === txnId);
    if (!t || t.amountHome == null || t.amountHome === 0) throw new Error("No such row.");
    if ((t.kind === "Spend" || t.kind === "Earn" || (t.to && t.to !== PERSON)) && entriesOn(l, txnId, ["split"]).length) throw new Error("That row is a split cost; take the split off first.");
    if (!l.people.some((p) => p.id === personId)) throw new Error("No such person.");
    if (entriesOn(l, txnId, ["forgiven"]).length) throw new Error("Part of that row is kept as your cost; undo that first.");
    // What they owe without this row, in case it already is theirs.
    const owes = l.debts.filter((d) => d.personId === personId && d.txnId !== txnId).reduce((s, d) => s + d.amount, 0);
    const kind: DebtKind = t.amountHome < 0 && owes >= 0 ? "lent" : "repaid";
    const batch = crypto.randomUUID();
    await io.write([
      // Taken from someone else (or said again): that decision goes whole, so undoing this one puts the row back as it was before both.
      ...entriesOn(l, txnId, ["repaid", "lent"]).map((j) => (j.batch ? undoBatch(j.batch) : undoJudgment(j.id))),
      debtJudgment(personId, { kind, amount: r2(-t.amountHome), txn: txnId }, "you", batch),
      ...judgeFields({ id: txnId, by: "you", batch }, { kind: "Move", to: PERSON, category: null, review: null }),
    ]);
    return { id: debtIdOf(await io.load(), batch)!, kind };
  }

  const debtIdOf = (l: Loaded, batch: string) => l.core.judgments.find((j) => j.batch === batch && j.field === "debt")?.id ?? null;

  /** Write down something owed with no bank row (amount > 0: they owe you; < 0: you owe them). */
  async function addManual(personId: string, amount: number, note: string) {
    if (!Number.isFinite(amount) || !r2(amount)) throw new Error("Give an amount: above 0 when they owe you, below 0 when you owe them.");
    if (!(await withPeople(io, [personId])).people.some((p) => p.id === personId)) throw new Error("No such person.");
    const batch = crypto.randomUUID();
    await io.write([debtJudgment(personId, { kind: "manual", amount: r2(amount), note }, "you", batch)]);
    return { id: debtIdOf(await io.load(), batch)! };
  }

  /**
   * Take an entry back. A split comes off that row for this person (your share goes up again);
   * a repayment is undone with its decision, so its row is back as it was.
   */
  async function removeDebt(id: string): Promise<{ decision: string | null }> {
    const l = await io.load();
    const j = l.core.judgments.find((x) => x.subjectType === "person" && x.field === "debt" && (x.id === id || x.value?.id === id));
    if (!j) throw new Error("No such entry.");
    if (j.undone) throw new Error("Already taken back.");
    const txn: string | null = j.value.txn ?? null;
    if (txn && j.value.kind !== "forgiven" && entriesOn(l, txn, ["forgiven"]).length) throw new Error("Part of that row is kept as your cost; undo that first.");
    if (j.value.kind === "split" && txn) {
      const { people, myWeight } = splitOf(l, txn)!;
      await splitRow(txn, { people: people.filter((p) => p.personId !== j.subjectId).map(({ personId, weight }) => ({ personId, weight })), myWeight });
      return { decision: null };
    }
    if (j.batch) {
      await io.write([undoBatch(j.batch)]);
      return { decision: j.by === "settle" ? j.batch : null };
    }
    await io.write([undoJudgment(j.id)]);
    return { decision: null };
  }

  /**
   * They won't pay back (part of) what they owe: a deposit came back short, an advance or a friend's part
   * you let go. That much becomes your cost on the rows you paid it from (newest first), so it counts
   * in that row's month like any cost: money you lent becomes a Spend in `category` for the part kept;
   * a split row's share goes up by it. Anything owed with no bank row behind it (written down by hand)
   * is only cleared. `amount` defaults to all they owe. One decision: undo any of its entries to take it back.
   */
  async function writeOff(personId: string, o: { amount?: number; category?: string | null } = {}) {
    const l = await io.load();
    if (!l.people.some((p) => p.id === personId)) throw new Error("No such person.");
    const mine = l.core.judgments.filter((j) => j.subjectType === "person" && j.subjectId === personId && j.field === "debt" && !j.undone && !j.proposed);
    const owes = mine.reduce((s, j) => s + cents(Number(j.value.amount)), 0);
    if (owes <= 0) throw new Error("They don't owe you anything.");
    const want = o.amount == null ? owes : cents(o.amount);
    if (!(want > 0) || want > owes) throw new Error(`Give an amount above 0 and at most what they owe (${(owes / 100).toFixed(2)}).`);
    const keptOn = (txn: string) => mine.filter((j) => j.value.kind === "forgiven" && j.value.txn === txn).reduce((s, j) => s - cents(Number(j.value.amount)), 0);
    const paid = mine
      .filter((j) => (j.value.kind === "lent" || j.value.kind === "split") && j.value.txn)
      .map((j) => ({ j, t: l.rows.find((r) => r.id === j.value.txn) }))
      .filter((x): x is { j: (typeof mine)[number]; t: Txn } => !!x.t && (x.t.amountHome ?? 0) < 0)
      .sort((a, b) => b.t.date.localeCompare(a.t.date) || b.t.id.localeCompare(a.t.id));
    const batch = crypto.randomUUID();
    const changes: Change[] = [];
    let left = want;
    let onRows = 0;
    for (const { j, t } of paid) {
      if (!left) break;
      const before = keptOn(t.id);
      const k = Math.min(left, cents(Number(j.value.amount)) - before);
      if (k <= 0) continue;
      const total = -cents(t.amountHome!);
      let next: Record<string, unknown>;
      if (j.value.kind === "lent") {
        const category = o.category?.trim();
        if (!category) throw new Error("Choose a category for the part they kept.");
        next = { kind: "Spend", to: null, category, review: null, share: (before + k) / total };
      } else next = { share: Math.min(1, t.share + k / total) };
      changes.push(debtJudgment(personId, { kind: "forgiven", amount: -k / 100, txn: t.id }, "you", batch), ...setRow(l, t, next, "you", { batch }));
      left -= k;
      onRows += k;
    }
    if (left) changes.push(debtJudgment(personId, { kind: "forgiven", amount: -left / 100, note: "Let go" }, "you", batch));
    await io.write(changes);
    return { id: debtIdOf(await io.load(), batch)!, cost: onRows / 100, cleared: left / 100 };
  }

  /**
   * Split every cost in a trip the same way, all or none. Rows already split differently are redone. `before` is what
   * each row had: `splitRow(id, split)` for each puts it back.
   */
  async function splitTrip(tripId: string, input: SplitInput) {
    const l = await withPeople(io, input.people.map((x) => x.personId));
    const rows = l.rows.filter((t) => t.trip === tripId && t.kind === "Spend" && (t.amountHome ?? 0) < 0).sort((a, b) => a.date.localeCompare(b.date));
    const changes = rows.flatMap((r) => {
      try {
        return splitChanges(l, r.id, input).changes;
      } catch (e) {
        throw new Error(`Nothing was split. ${r.date} ${r.name}: ${(e as Error).message}`);
      }
    });
    const before = rows.map((r) => ({ id: r.id, split: splitNow(l, r.id) }));
    await io.write(changes);
    return { rows: rows.length, before };
  }

  return { listDebts, splitOf: async (txnId: string) => splitOf(await io.load(), txnId), splitRow, assignRow, addManual, removeDebt, writeOff, splitTrip };
}
