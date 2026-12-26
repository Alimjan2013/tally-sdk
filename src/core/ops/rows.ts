/** Bank rows: list, change, add and remove; related-row groups. */
import { countedRows } from "../places/counted";
import { createGroup, summarizeGroup, toGroup, updateGroup, type GroupInput, type GroupSummary } from "../groups";
import { validatePatch, type TxnPatch } from "../ledger";
import type { Txn } from "../report";
import { knowFrom } from "../know";
import { savingsAccount } from "../rule-engine";
import type { RawRow } from "../types";
import type { Change } from "../store";
import { UUID, r2 } from "../util";
import { setRow, swapEvent } from "../row-change";
import { entriesOn } from "../debts";
import { keepsDebts, undoKeepsDebts } from "../undo";
import type { Ledger, Loaded } from "../view";
import { decisions, judge, judgeFields, thingInsert, thingsOf, undoBatch } from "../view";
import { inSharedEvent } from "../steps/groups";
import { REMOVED } from "../project";
import { alreadyHave } from "../steps/import";

/** The fields that say what a row is. */
const ANSWER = new Set(["kind", "category", "to", "review"]);

export function rowOps(io: Ledger) {
  async function getTxn(id: string): Promise<Txn | null> {
    return countedRows(await io.load()).find((r) => r.id === id) ?? null;
  }

  /** The rows as tally sees them now, optionally only those from..to ("YYYY-MM-DD", both included). */
  async function rows(range: { from?: string; to?: string } = {}): Promise<Txn[]> {
    return countedRows(await io.load()).filter((r) => (!range.from || r.date >= range.from) && (!range.to || r.date <= range.to));
  }

  /** What changing a row writes, all in this batch. */
  function rowChanges(l: Loaded, id: string, change: TxnPatch, batch: string): Change[] {
    const given = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
    const patch = Object.keys(given).length ? validatePatch(given) : {};
    if (typeof patch === "string") throw new Error(patch);
    const before = l.rows.find((r) => r.id === id);
    if (!before) throw new Error("not found");
    if (patch.group && !UUID.test(patch.group)) throw new Error("bad group id");
    if (patch.trip && !UUID.test(patch.trip)) throw new Error("bad trip id");
    keepsDebts(l, before, patch);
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
    if (patch.amountHome !== undefined) {
      const fact = l.core.facts.find((f) => f.id === id)!;
      if (fact.amount != null) throw new Error("The bank gave this payment's amount; only a line in another currency can be given one.");
      // The judgment is about the line as the bank sent it, before a rule turned its sign.
      stmts.push(judge({ id, field: "eur", value: r2(patch.amountHome) * (l.current("fact", id, "sign")?.value === -1 ? -1 : 1), by: "you", batch }));
    }
    // Putting a row back to "needs review" (Undo in the Inbox) takes back your last answer about it.
    if (patch.needsReview === true) {
      const last = decisions(l).find((d) => d.txnId === id && d.step === "you" && !d.undone && d.applied && "kind" in d.result);
      if (last) {
        undoKeepsDebts(l, [last.id], ["kind", "to"]);
        stmts.push(undoBatch(last.id));
        // Only the answer goes: a name or note given with it stays, whatever happens to this change (so no batch).
        for (const j of last.judgments) if (!ANSWER.has(j.field) && l.current("fact", id, j.field)?.id === j.id) stmts.push(judge({ id, field: j.field, value: j.value, by: "you" }));
      }
    }
    // Your answer about what the row is: one decision (rules are learned from these).
    const answer = (patch.kind !== undefined || "category" in patch || "to" in patch) && patch.needsReview !== true;
    if (answer) {
      // An answer settles the row, unless you say it still needs a look.
      if (patch.needsReview === undefined && before.needsReview) next.review = null;
      const now = countedRows(l).find((r) => r.id === id)!;
      const kind = next.kind ?? now.kind;
      const said = { kind, category: "category" in next ? next.category : now.category, to: "to" in next ? next.to : kind === "Move" ? (now.to ?? null) : null };
      const { kind: _k, category: _c, to: _t, ...rest } = next;
      stmts.push(...judgeFields({ id, by: "you", batch, confidence: 1, reason: "Your answer" }, said), ...setRow(l, before, rest, "you", { batch }));
    } else stmts.push(...setRow(l, before, next, "you", { batch }));
    if (patch.category && !thingsOf(l, "category").some((t) => t.name === patch.category)) stmts.push(thingInsert({ type: "category", key: patch.category, name: patch.category }));
    return stmts;
  }

  /** Changes several rows, all or none. A batch for each, in the same order, so one of them can be undone alone. */
  async function updateMany(list: { id: string; change: TxnPatch }[]): Promise<{ batches: string[] }> {
    if (new Set(list.map((x) => x.id)).size < list.length) throw new Error("A payment is in this list twice.");
    const l = await io.load();
    const batches = list.map(() => crypto.randomUUID());
    const added = new Set<string>();
    const changes = list.flatMap(({ id, change }, i) => rowChanges(l, id, change, batches[i]!)).filter((c) => {
      // A category that is new is made once.
      if (c.op !== "putThing") return true;
      return !added.has(c.thing.name) && !!added.add(c.thing.name);
    });
    await io.write(changes);
    return { batches };
  }

  return {
    getTxn,
    rows,
    updateMany,
    async categoryOptions() {
      const l = await io.load();
      return [...new Set([...thingsOf(l, "category").map((t) => t.name), ...countedRows(l).map((r) => r.category).filter((c): c is string => !!c)])].sort();
    },

    /** Changes a row. `undo(batch)` takes the whole change back (an answer you took off with `needsReview: true` stays off). */
    async updateTxn(id: string, change: TxnPatch): Promise<Txn & { batch: string }> {
      const { batches } = await updateMany([{ id, change }]);
      return { ...(await getTxn(id))!, batch: batches[0]! };
    },

    /**
     * Takes bank lines back, as if they were never imported: a file put in the wrong account, a payment added by
     * mistake. Importing the same lines again brings them in as new. All or nothing; `undo(batch)` puts them back,
     * until they are imported again.
     * What was tied to them waits again: the other side of a transfer, a receipt.
     */
    async removeRows(ids: string[]): Promise<{ removed: number; batch: string }> {
      const l = await io.load();
      const gone = new Set(ids);
      const rows = l.rows.filter((r) => gone.has(r.id));
      if (rows.length < gone.size) throw new Error("not found");
      for (const r of rows) {
        const of = `"${r.name}" (${r.date})`;
        if (entriesOn(l, r.id).length) throw new Error(`${of} is part of what someone and you owe each other. Take it off their balance first.`);
        if (inSharedEvent(l, r.id)) throw new Error(`${of} is in a shared event. Take it out there first.`);
      }
      const batch = crypto.randomUUID();
      const say = (id: string, fields: Record<string, unknown>, reason: string) => judgeFields({ id, by: "you", batch, confidence: 1, reason }, fields);
      const pairOf = (id: string): string | undefined => l.current("fact", id, "transfer")?.value ?? undefined;
      const others = new Set(rows.map((r) => pairOf(r.id)));
      await io.write([
        ...rows.flatMap((r) => say(r.id, { ignore: REMOVED }, "Taken back")),
        ...l.rows
          .filter((r) => !gone.has(r.id) && (others.has(r.id) || gone.has(pairOf(r.id) ?? "")))
          .flatMap((r) => say(r.id, { ...(pairOf(r.id) ? { transfer: null } : {}), ...(r.about === "settlement" ? {} : { review: true }) }, "The other side of this transfer was taken back")),
        ...l.documents.filter((d) => d.txnId && gone.has(d.txnId)).flatMap((d) => say(d.id, { entry: null }, "Its payment was taken back")),
      ]);
      return { removed: rows.length, batch };
    },

    alreadyHave: async (rows: RawRow[]) => alreadyHave((await io.load()).core, rows),




    async listGroups(): Promise<GroupSummary[]> {
      const l = await io.load();
      const groups = thingsOf(l, "event").filter((t) => t.data.kind === "group").map(toGroup);
      return groups
        .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
        .map((g) => summarizeGroup(g, countedRows(l).filter((t) => t.group === g.id)));
    },

    createGroup: (input: GroupInput) => createGroup(io, input),
    updateGroup: (id: string, input: GroupInput) => updateGroup(io, id, input),
  };
}
