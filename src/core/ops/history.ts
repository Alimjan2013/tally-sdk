/** What was said about payments, by whom and why: how a number came to be what it is. */
import type { Judgment, Maker } from "../project";
import type { Ledger } from "../view";

export interface HistoryRow {
  id: string;
  date: string;
  name: string;
  amountHome: number | null;
}

/** Things said at once about one or more payments. */
export interface HistoryChange {
  /** The batch: what an undo takes. */
  id: string;
  at: string;
  by: Maker;
  reason: string;
  /** When it was taken back, if it was. */
  undone: string | null;
  changed: { row: HistoryRow; field: string; before: unknown; now: unknown; person?: string | null }[];
}

export interface HistoryQuery {
  /** Only this payment. */
  rowId?: string;
  /** Or the payments dated from..to ("YYYY-MM-DD", both included). */
  from?: string;
  to?: string;
  /** Only what was said or taken back from this moment on (ISO), and the lines that came in since. */
  since?: string;
}

const lastTouched = (c: HistoryChange) => (c.undone && c.undone > c.at ? c.undone : c.at);

export const historyOps = (io: Ledger) => ({
  /** Newest first. With `since`: why a month that was over still changed. */
  async list(q: HistoryQuery): Promise<{ changes: HistoryChange[]; added: HistoryRow[] }> {
    const l = await io.load();
    const rows = new Map<string, HistoryRow>();
    for (const r of l.rows)
      if (q.rowId ? r.id === q.rowId : (!q.from || r.date >= q.from) && (!q.to || r.date <= q.to)) rows.set(r.id, { id: r.id, date: r.date, name: r.name, amountHome: r.amountHome });
    const people = new Map(l.people.map((p) => [p.id, p.name]));
    const said = new Map<string, Judgment[]>();
    const out = new Map<string, HistoryChange>();
    for (const j of [...l.core.judgments].sort((a, b) => a.created.localeCompare(b.created))) {
      const debt = j.subjectType === "person" && j.field === "debt";
      const row = rows.get(j.subjectType === "fact" ? j.subjectId : debt ? j.value?.txn : "");
      if (!row || j.proposed) continue;
      let before: unknown = null;
      if (!debt) {
        const field = `${row.id} ${j.field}`;
        const earlier = said.get(field) ?? [];
        // What it was then: the last thing said that nobody had taken back yet.
        before = earlier.filter((x) => !x.undone || x.undone > j.created).at(-1)?.value ?? null;
        said.set(field, [...earlier, j]);
      }
      // An answer that leaves a field empty that was empty says nothing.
      if (!debt && before == null && j.value == null) continue;
      if (q.since && j.created < q.since && !(j.undone && j.undone >= q.since)) continue;
      const id = j.batch ?? j.id;
      const change = out.get(id) ?? { id, at: j.created, by: j.by, reason: j.reason, undone: j.undone, changed: [] };
      const person = debt ? j.subjectId : j.value?.personId;
      change.changed.push({ row, field: j.field, before, now: j.value, ...(person ? { person: people.get(person) ?? null } : {}) });
      out.set(id, change);
    }
    return {
      changes: [...out.values()].sort((a, b) => lastTouched(b).localeCompare(lastTouched(a))),
      added: q.since ? l.core.facts.filter((f) => f.created >= q.since!).flatMap((f) => rows.get(f.id) ?? []) : [],
    };
  },
});
