/** Bank rows: list, change, import and pair transfers; related-row groups. */
import { createGroup, summarizeGroup, toGroup, updateGroup, type GroupInput, type GroupSummary } from "../groups";
import type { TxnPatch } from "../ledger";
import type { Txn } from "../report";
import { knowFrom } from "../know";
import { savingsAccount } from "../rule-engine";
import type { RawRow } from "../types";
import type { Change } from "../store";
import { setRow, swapEvent } from "../row-change";
import type { Ledger } from "../view";
import { decisions, judgeFields, thingInsert, thingsOf, undoBatch } from "../view";
import { alreadyHave } from "../steps/import";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function rowOps(io: Ledger) {
  async function getTxn(id: string): Promise<Txn | null> {
    return (await io.load()).rows.find((r) => r.id === id) ?? null;
  }

  /** The rows as tally sees them now, optionally only those from..to ("YYYY-MM-DD", both included). */
  async function rows(range: { from?: string; to?: string } = {}): Promise<Txn[]> {
    return (await io.load()).rows.filter((r) => (!range.from || r.date >= range.from) && (!range.to || r.date <= range.to));
  }

  return {
    getTxn,
    rows,
    async categoryOptions() {
      const l = await io.load();
      return [...new Set([...thingsOf(l, "category").map((t) => t.name), ...l.rows.map((r) => r.category).filter((c): c is string => !!c)])].sort();
    },

    async updateTxn(id: string, patch: TxnPatch) {
      const l = await io.load();
      const before = l.rows.find((r) => r.id === id);
      if (!before) throw new Error("not found");
      if (patch.group && !UUID.test(patch.group)) throw new Error("bad group id");
      if (patch.trip && !UUID.test(patch.trip)) throw new Error("bad trip id");
      const next: Record<string, unknown> = {};
      if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
      if (patch.kind !== undefined) next.kind = patch.kind;
      if ("category" in patch) next.category = patch.category ?? null;
      // Only a Move has a "to": another kind clears it.
      // "@savings": the savings account your words for this row point to (your "savings" rules).
      if ("to" in patch) next.to = patch.to === "@savings" ? savingsAccount(`${before.bankName ?? before.name} ${before.notes}`, knowFrom(l.things)) : (patch.to ?? null);
      else if (patch.kind !== undefined && patch.kind !== "Move" && before.to) next.to = null;
      if (patch.needsReview !== undefined) next.review = patch.needsReview ? true : null;
      if (patch.share !== undefined) next.share = patch.share;
      if (patch.notes !== undefined) next.notes = patch.notes || null;
      if (patch.group !== undefined || patch.trip !== undefined) {
        let events: string[] = l.current("fact", id, "events")?.value ?? [];
        if (patch.group !== undefined) events = swapEvent(l, events, "group", patch.group);
        if (patch.trip !== undefined) events = swapEvent(l, events, "trip", patch.trip);
        next.events = events.length ? events : null;
      }
      const stmts: Change[] = [];
      // Putting a row back to "needs review" (Undo in the Inbox) takes back your last answer about it.
      if (patch.needsReview === true) {
        const last = decisions(l).find((d) => d.txnId === id && d.step === "you" && !d.undone && d.applied && "kind" in d.result);
        if (last) stmts.push(undoBatch(last.id));
      }
      // Your answer about what the row is: one decision (rules are learned from these).
      const answer = (patch.kind !== undefined || "category" in patch || "to" in patch) && patch.needsReview !== true;
      if (answer) {
        const batch = crypto.randomUUID();
        const said = { kind: next.kind ?? before.kind, category: "category" in next ? next.category : before.category, to: "to" in next ? next.to : (next.kind ?? before.kind) === "Move" ? (before.to ?? null) : null };
        const { kind: _k, category: _c, to: _t, ...rest } = next;
        stmts.push(...judgeFields({ id, by: "you", batch, confidence: 1, reason: "Your answer" }, said), ...setRow(l, before, rest, "you"));
      } else stmts.push(...setRow(l, before, next, "you"));
      if (patch.category && !thingsOf(l, "category").some((t) => t.name === patch.category)) stmts.push(thingInsert({ type: "category", key: patch.category, name: patch.category }));
      await io.write(stmts);
      return (await getTxn(id))!;
    },

    alreadyHave: async (rows: RawRow[]) => alreadyHave((await io.load()).core, rows),




    async listGroups(): Promise<GroupSummary[]> {
      const l = await io.load();
      const groups = thingsOf(l, "event").filter((t) => t.data.kind === "group").map(toGroup);
      return groups
        .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
        .map((g) => summarizeGroup(g, l.rows.filter((t) => t.group === g.id)));
    },

    createGroup: (input: GroupInput) => createGroup(io, input),
    updateGroup: (id: string, input: GroupInput) => updateGroup(io, id, input),
  };
}
