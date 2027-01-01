/** Fill an empty database with tally's made-up demo data: four months of rows, receipt items, balance checks and a rule. */
import { DEMO_ACCOUNTS, DEMO_ANSWERS, demoSnapshots, demoTxns } from "../core/demo";
import { demoReceipt } from "../core/receipts";
import { thingInsert, thingUpdate, thingsOf } from "../core/view";
import type { LedgerStore } from "../sqlite/ledger";

export async function seedDemo(store: LedgerStore) {
  // The demo household's accounts come first: everything else is about them.
  for (const a of DEMO_ACCOUNTS) await store.accounts.save(a);
  await store.tell({ timeZone: "Europe/Berlin" });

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
  const core = await store.store.load();
  await store.store.apply([
    ...thingsOf(core, "category")
      .filter((t) => mark[t.name])
      .map((t) => thingUpdate(t.id, { data: { ...t.data, ...mark[t.name] } })),
    // Which categories the Inbox's answers and transfer matching file into.
    ...Object.entries(DEMO_ANSWERS).map(([answer, name]) => thingInsert({ type: "category", key: name, name, data: { answer } })),
  ]);
  const ids = new Map((await store.store.load()).facts.filter((f) => f.type === "bank").map((f) => [f.externalId, f.id]));

  const match = await store.step("transfers", { from: "2026-01-01" });
  for (const s of demoSnapshots()) await store.balances.addSnapshot({ account: s.account, date: s.date, balance: s.balance, currency: s.currency, source: s.source, expected: s.expected, gap: s.gap, note: s.note });
  await store.balances.saveLoans([{ name: "Camper van", payments: [{ month: "2026-06", amount: 1500 }, { month: "2027-06", amount: 4500 }, { month: "2028-06", amount: 6000 }], repaid: 1500, savedIn: [{ account: "Rainy Day", upTo: 5000 }] }]);
  await store.rules.save({ merchant: "greengrocer", kind: "Spend", category: "Groceries", share: null });

  // One linked receipt (Corner Foods) and one still waiting for its bank row.
  const corner = txns.find((t) => t.name === "Corner Foods" && t.date.startsWith("2026-11"))!;
  const r = demoReceipt(corner.date);
  await store.receipts.save({ date: corner.date, ledgerRow: ids.get(corner.id)!, items: r.items.map(({ original: _o, ...i }) => i), replace: false, store: r.store, total: r.total, source: "demo" });
  await store.receipts.save({ date: "2026-11-28", ledgerRow: null, items: [{ item: "Train ticket Berlin–Hamburg", price: 23.9, discount: false, subCategory: "Travel" }], replace: false, store: "Railway (demo)", total: 23.9, note: "Train ticket", source: "demo" });

  return { rows: txns.length, linkedPairs: match.linkedPairs };
}
