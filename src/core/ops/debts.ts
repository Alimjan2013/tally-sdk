/** What people owe you, on the database: splits, repayments, manual entries (see core/debts.ts). */
import { r2 } from "../util";
import type { Ledger, Loaded } from "../view";
import { undoBatch, undoJudgment } from "../view";
import { setRow } from "../row-change";
import type { Maker } from "../project";
import { PERSON } from "../types";
import { debtJudgment, splitParts, type Debt, type DebtKind } from "../debts";
import type { Change } from "../store";
import type { Txn } from "../report";

const cents = (n: number) => Math.round(n * 100);

export interface SplitInput {
  people: { personId: string; weight: number }[];
  myWeight: number;
}

export function debtOps(io: Ledger) {
  async function listDebts(): Promise<Debt[]> {
    return [...(await io.load()).debts].sort((a, b) => b.date.localeCompare(a.date));
  }

  /** The live debt judgments (entries) on a row. */
  const entriesOn = (l: Loaded, txnId: string, kinds: DebtKind[]) =>
    l.core.judgments.filter((j) => j.subjectType === "person" && j.field === "debt" && !j.undone && !j.proposed && j.value?.txn === txnId && kinds.includes(j.value.kind));

  /**
   * Split a cost you paid with these people. Replaces any split the row had; an empty list makes the
   * row all yours again. The row's share becomes your part, so your totals show only what it cost you.
   */
  async function splitRow(txnId: string, input: SplitInput) {
    const l = await io.load();
    const t = l.rows.find((r) => r.id === txnId);
    if (!t) throw new Error("No such row.");
    if (t.kind !== "Spend" || !((t.amountHome ?? 0) < 0)) throw new Error("Only a cost you paid can be split.");
    if (entriesOn(l, txnId, ["lent", "forgiven"]).length) throw new Error("Part of that row was money you laid out for someone; undo what they kept first.");
    const total = -t.amountHome!;
    const { parts, share } = input.people.length ? splitParts(total, input.people, input.myWeight) : { parts: [], share: 1 };
    await io.write([
      ...entriesOn(l, txnId, ["split"]).map((j) => undoJudgment(j.id)),
      ...parts.map((p) => debtJudgment(p.personId, { kind: "split", amount: p.amount, weight: p.weight, txn: txnId }, "you")),
      ...setRow(l, t, { share }, "you"),
    ]);
    return { share, parts };
  }

  /**
   * Say a row is money between you and this person (they paid you back, you lent or paid them).
   * The row becomes a Move with that person (counts 0) and moves their balance by the row's amount.
   * One decision: taking the entry back puts the row back as it was.
   */
  async function assignRow(txnId: string, personId: string, source: "you" | "auto" = "you") {
    const l = await io.load();
    const t = l.rows.find((r) => r.id === txnId);
    if (!t || t.amountHome == null || t.amountHome === 0) throw new Error("No such row.");
    if ((t.kind === "Spend" || t.kind === "Earn" || (t.to && t.to !== PERSON)) && entriesOn(l, txnId, ["split"]).length) throw new Error("That row is a split cost; take the split off first.");
    if (!l.people.some((p) => p.id === personId)) throw new Error("No such person.");
    const owes = l.debts.filter((d) => d.personId === personId).reduce((s, d) => s + d.amount, 0);
    const kind: DebtKind = t.amountHome < 0 && owes >= 0 ? "lent" : "repaid";
    const batch = crypto.randomUUID();
    const by: Maker = source === "auto" ? "settle" : "you";
    await io.write([
      ...entriesOn(l, txnId, ["repaid", "lent"]).map((j) => undoJudgment(j.id)),
      debtJudgment(personId, { kind, amount: r2(-t.amountHome), txn: txnId }, by, batch),
      ...setRow(l, t, { kind: "Move", to: PERSON, category: null, review: null }, by, { batch }),
    ]);
    return { id: debtIdOf(await io.load(), batch)!, kind };
  }

  const debtIdOf = (l: Loaded, batch: string) => l.core.judgments.find((j) => j.batch === batch && j.field === "debt")?.id ?? null;

  /** Write down something owed with no bank row (amount > 0: they owe you; < 0: you owe them). */
  async function addManual(personId: string, amount: number, note: string) {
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
      const all = entriesOn(l, txn, ["split"]);
      const rest = all.filter((x) => x.id !== j.id);
      const w = all.reduce((s, x) => s + (Number(x.value.weight ?? 1) || 1), 0);
      const t = l.rows.find((r) => r.id === txn)!;
      // Your weight is whatever made your share: share = mine / (mine + others).
      const myWeight = t.share >= 1 || !w ? 1 : Math.round(((t.share * w) / (1 - t.share)) * 1000) / 1000;
      await splitRow(txn, { people: rest.map((x) => ({ personId: x.subjectId, weight: Number(x.value.weight ?? 1) || 1 })), myWeight });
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

  /** Split every cost in a trip the same way. Rows already split differently are redone. */
  async function splitTrip(tripId: string, input: SplitInput) {
    const rows = (await io.load()).rows.filter((t) => t.trip === tripId && t.kind === "Spend" && (t.amountHome ?? 0) < 0).sort((a, b) => a.date.localeCompare(b.date));
    for (const r of rows) await splitRow(r.id, input);
    return { rows: rows.length };
  }

  return { listDebts, splitRow, assignRow, addManual, removeDebt, writeOff, splitTrip };
}
