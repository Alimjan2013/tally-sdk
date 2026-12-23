/** Fill an empty database (the demo account's schema) with tally's made-up demo data: four months of rows, a trip, receipt items, balance checks and a rule. */
import type { Db } from "./db/client";
import { dbStore, load, write } from "./db/core";
import { runStep } from "./pipeline";
import { thingInsert, thingUpdate, thingsOf } from "./view";
import { neonStore } from "./db/neon-store";
import { DEMO_ACCOUNTS, DEMO_ANSWERS, demoGroups, demoSnapshots, demoTxns } from "./demo";
import { demoReceipt } from "./receipts";

export async function seedDemo(db: Db) {
  const store = neonStore(db);
  // The demo household's accounts come first: everything else is about them.
  for (const a of DEMO_ACCOUNTS) await store.accounts.save(a);
  await store.tell({ timeZone: "Europe/Berlin" });

  const groupIds = new Map<string, string>();
  for (const g of demoGroups()) groupIds.set(g.id, (await store.groups.create({ name: g.name, date: g.date, notes: g.notes })).id);

  const txns = demoTxns();
  await store.import(
    txns.map((t) => ({
      importId: t.id,
      account: t.account!,
      date: t.date,
      name: t.name,
      amount: t.amountHome!,
      currency: "EUR",
      amountHome: t.amountHome,
      fee: 0,
      bankType: "Demo",
      kind: t.kind!,
      category: t.category,
      to: t.to,
      share: t.share,
      needsReview: t.needsReview,
      notes: t.notes,
    })),
  );
  // What the demo user told tally about categories: one kept apart in reports, two everyday ones.
  const mark: Record<string, Record<string, boolean>> = { "Summer House": { apart: true }, "Groceries": { everyday: true }, "Restaurants": { everyday: true } };
  await write(db, [
    ...thingsOf(await load(db), "category")
      .filter((t) => mark[t.name])
      .map((t) => thingUpdate(t.id, { data: { ...t.data, ...mark[t.name] } })),
    // Which categories the Inbox's answers and transfer matching file into.
    ...Object.entries(DEMO_ANSWERS).map(([answer, name]) => thingInsert({ type: "category", key: name, name, data: { answer } })),
  ]);
  const ids = new Map((await db.query("select id::text, external_id from facts where type = 'bank'")).map((r) => [r.external_id, r.id]));
  for (const t of txns) if (t.group) await store.rows.update(ids.get(t.id)!, { group: groupIds.get(t.group)! });

  const match = await runStep(dbStore(db), "transfers", { from: "2026-01-01" });
  for (const s of demoSnapshots()) await store.balances.addSnapshot({ account: s.account, date: s.date, balance: s.balance, currency: s.currency, source: s.source, expected: s.expected, gap: s.gap, note: s.note });
  await store.rules.save({ merchant: "greengrocer", kind: "Spend", category: "Groceries", share: null });

  // One linked receipt (Corner Foods) and one still waiting for its bank row.
  const corner = txns.find((t) => t.name === "Corner Foods" && t.date.startsWith("2026-11"))!;
  const r = demoReceipt(corner.date);
  await store.receipts.save({ date: corner.date, ledgerRow: ids.get(corner.id)!, items: r.items.map(({ original: _o, ...i }) => i), replace: false, store: r.store, total: r.total, source: "demo" });
  await store.receipts.save({ date: "2026-11-28", ledgerRow: null, items: [{ item: "Train ticket Berlin–Hamburg", price: 23.9, discount: false, subCategory: "Travel" }], replace: false, store: "Railway (demo)", total: 23.9, note: "Train ticket", source: "demo" });

  return { rows: txns.length, groups: groupIds.size, linkedPairs: match.linkedPairs };
}
