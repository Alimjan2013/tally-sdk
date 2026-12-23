// Split a dinner with two friends and see who still owes you. Run: bun examples/split-bill.ts
import { readFileSync } from "node:fs";
import { createTally, memoryStore, myAmount } from "@is-ali/tally-sdk";
import { csv } from "@is-ali/tally-sdk/sources";

const file = (name: string) => readFileSync(new URL(`data/${name}`, import.meta.url), "utf8");

// `today` is pinned so this old sample statement reads the same in any year (settle-up looks 150 days back).
const tally = createTally({ store: memoryStore(), today: () => "2026-12-01" });
await tally.tell({
  // Savings is not imported here (ledger: false): money sent there is saving, not spending.
  accounts: [{ name: "Everyday" }, { name: "Savings", kind: "savings", ledger: false }],
  rules: [
    { id: "own", when: { name: "own transfer" }, then: { kind: "Move", to: "Savings" } },
    { id: "salary", when: { name: "acme", direction: "in" }, then: { kind: "Earn", category: "Salary" } },
    { id: "spend", when: { direction: "out" }, then: { kind: "Spend", category: "@merchant" } },
  ],
  categoryRules: [{ pattern: "ravintola", category: "Dining" }],
});
await tally.import(csv(file("everyday.csv"), { account: "Everyday", date: "Booking date", amount: "Amount", text: "Counterparty", notes: "Message", dateOrder: "dmy", decimal: "," }));
await tally.run();

// The people you share costs with. `aliases` are how their name shows up in your bank text.
const matti = await tally.people.create({ name: "Matti", aliases: ["MATTI VIRTANEN"] });
const liisa = await tally.people.create({ name: "Liisa" });

// Split the dinner three ways: one part each for them, one for you.
const dinner = (await tally.rows.list({ from: "2026-11-14", to: "2026-11-14" })).find((r) => r.name.includes("SAKURA"))!;
await tally.debts.split(dinner.id, { people: [{ personId: matti.id, weight: 1 }, { personId: liisa.id, weight: 1 }], myWeight: 1 });

// run() again: settle-up sees Matti's 30.00 coming in, names him, and books it against what he owes.
await tally.run();

// Each person's balance (> 0: they owe you), with the entries behind it.
const balances = await tally.debts.balances();
for (const p of [matti, liisa]) console.log(`${p.name} owes you ${(balances.find((b) => b.personId === p.id)?.owes ?? 0).toFixed(2)}`);

// What a row cost you: amount x your share (the split made it 1/3).
const after = (await tally.rows.get(dinner.id))!;
console.log(`dinner cost you ${(-myAmount(after)).toFixed(2)} of ${(-after.amountHome!).toFixed(2)}`);
console.log(`November spending ${(await tally.report("2026-11"))!.spending}`);
