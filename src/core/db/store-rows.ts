/** Bank rows: list, change, import and pair transfers; related-row groups. */
import { summarizeGroup, type Group, type GroupInput, type GroupSummary } from "../groups";
import type { TxnPatch } from "../ledger";
import { PAYBACK_NOTE, planMatch, type MatchCandidate } from "../match";
import type { Txn } from "../report";
import { knowFrom } from "../know";
import { savingsAccount } from "../rule-engine";
import type { LedgerRow, RawRow } from "../types";
import type { Db, Statement } from "./client";
import { decidedRow, setRow, swapEvent } from "./row-change";
import { decisions, judgeFields, load, thingInsert, thingUpdate, thingsOf, undoBatch, write } from "./core";
import { alreadySynced } from "../bank/sync";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function rowStore(db: Db) {
  async function getTxn(id: string): Promise<Txn | null> {
    return (await load(db)).rows.find((r) => r.id === id) ?? null;
  }

  async function listTxns(from: string, to: string): Promise<Txn[]> {
    return (await load(db)).rows.filter((r) => r.date >= from && r.date <= to);
  }

  async function matchTransfers(from: string, dryRun: boolean) {
    const l = await load(db);
    const know = knowFrom(l.things);
    const pairedTo = new Map<string, string>();
    for (const t of l.rows) {
      const to = l.current("fact", t.id, "transfer")?.value;
      if (to) pairedTo.set(t.id, to);
    }
    const paired = new Set(pairedTo.values());
    const rows = l.rows.filter((t) => t.date >= from && ((t.kind === "Move" && !t.to) || t.about === "settlement"));
    const cands: MatchCandidate[] = rows.map((t) => ({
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
    if (!dryRun) {
      const s: Statement[] = [];
      const byId = new Map(l.rows.map((t) => [t.id, t]));
      // Each change is one decision of the transfer step (undo puts the row back as it was).
      const dec = (id: string, next: Record<string, unknown>, reason: string) => s.push(...setRow(l, byId.get(id)!, next, "transfer", { batch: crypto.randomUUID(), confidence: 1, reason }));
      for (const fx of plan.fixes) dec(fx.id, { kind: fx.kind, to: null, review: null, ...(fx.category ? { category: fx.category } : {}), notes: fx.note }, fx.note);
      for (const [out, inn] of plan.pairs) dec(out, { transfer: inn }, "Same amount into your other account");
      for (const { id, to } of plan.savings) dec(id, { kind: "Move", to, review: null, notes: `To ${to} (no matching transfer found)` }, `To ${to}: no matching transfer found`);
      for (const id of plan.toFlag) s.push(...setRow(l, byId.get(id)!, { review: true }, "transfer"));
      for (const id of plan.paybacks) dec(id, { kind: "Spend", to: null, category: know.tags?.answers?.payback ?? null, notes: PAYBACK_NOTE }, PAYBACK_NOTE);
      await write(db, s);
    }
    return plan.summary;
  }

  const groupOf = (t: { id: string; name: string; data: Record<string, any> }): Group => ({ id: t.id, name: t.name, date: t.data.date ?? null, notes: t.data.notes ?? "" });

  async function saveGroup(id: string | null, input: GroupInput): Promise<Group> {
    const l = await load(db);
    const cur = id ? thingsOf(l, "event").find((t) => t.id === id && t.data.kind === "group") : undefined;
    if (id && !cur) throw new Error("No such group.");
    const data = { kind: "group", date: input.date !== undefined ? input.date : (cur?.data.date ?? null), notes: input.notes ?? cur?.data.notes ?? "" };
    const newId = id ?? crypto.randomUUID();
    await write(db, [cur ? thingUpdate(newId, { name: input.name, data }) : thingInsert({ id: newId, type: "event", name: input.name!, data })]);
    return groupOf(thingsOf(await load(db), "event").find((t) => t.id === newId)!);
  }

  /** Import ids of these rows that tally already has: the same id, or (for a statement) the same line from the bank sync. */
  async function alreadyHave(rows: RawRow[]) {
    const facts = (await load(db)).core.facts;
    const ids = new Set(facts.filter((x) => x.type === "bank" && x.externalId).map((x) => x.externalId!));
    return new Set([...rows.filter((r) => ids.has(r.importId)).map((r) => r.importId), ...alreadySynced(rows, facts)]);
  }

  return {
    getTxn,
    listTxns,
    async categoryOptions() {
      const l = await load(db);
      return [...new Set([...thingsOf(l, "category").map((t) => t.name), ...l.rows.map((r) => r.category).filter((c): c is string => !!c)])].sort();
    },

    async updateTxn(id: string, patch: TxnPatch) {
      const l = await load(db);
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
      const stmts: Statement[] = [];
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
      await write(db, stmts);
      return (await getTxn(id))!;
    },

    alreadyHave,

    /**
     * Bank lines in, as facts: what the bank said, nothing decided. The rules step of the pipeline decides them
     * (see core/pipeline.ts). A row that already carries a decision (demo data, tests) keeps it, made by "import".
     */
    async importRows(rows: (RawRow & Partial<Pick<LedgerRow, "kind" | "category" | "to" | "share" | "needsReview" | "about">>)[]) {
      const l = await load(db);
      const existing = await alreadyHave(rows);
      const fresh: typeof rows = [];
      for (const r of rows) if (!existing.has(r.importId)) (existing.add(r.importId), fresh.push(r));
      const errors: string[] = [];
      let created = 0;
      const cats = new Set(thingsOf(l, "category").map((t) => t.name));
      for (let i = 0; i < fresh.length; i += 100) {
        const chunk = fresh.slice(i, i + 100);
        const stmts: Statement[] = [];
        for (const r of chunk) {
          const id = crypto.randomUUID();
          const data = Object.fromEntries(Object.entries({ bankText: r.name || "(no description)", origAmount: r.amount, origCurrency: r.currency, fee: r.fee || null, bankType: r.bankType || null, bankNotes: (!r.kind && r.notes) || null }).filter(([, v]) => v != null && v !== ""));
          stmts.push({
            text: "insert into facts (id, type, source, external_id, account, date, amount, currency, data) values ($1, 'bank', 'import', $2, $3, $4, $5, 'EUR', $6::jsonb)",
            params: [id, r.importId, r.account, r.date, r.amountEur, JSON.stringify(data)],
          });
          if (r.kind) stmts.push(...decidedRow(id, "import", { ...r, kind: r.kind }, cats));
        }
        try {
          await write(db, stmts);
          created += chunk.length;
        } catch (e) {
          errors.push(`${chunk[0].date}…: ${(e as Error).message}`);
        }
      }
      return { created, skipped: rows.length - fresh.length, errors };
    },

    matchTransfers,

    async listGroups(): Promise<GroupSummary[]> {
      const l = await load(db);
      const groups = thingsOf(l, "event").filter((t) => t.data.kind === "group").map(groupOf);
      return groups
        .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
        .map((g) => summarizeGroup(g, l.rows.filter((t) => t.group === g.id)));
    },

    createGroup: (input: GroupInput) => saveGroup(null, input),
    updateGroup: (id: string, input: GroupInput) => saveGroup(id, input),
  };
}
