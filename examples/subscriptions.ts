// Find subscriptions and other monthly payments, and when each charges next. Run: bun examples/subscriptions.ts
import { readFileSync } from "node:fs";
import { createTally, memoryStore } from "@is-ali/tally-sdk";
import { csv } from "@is-ali/tally-sdk/sources";

const file = (name: string) => readFileSync(new URL(`data/${name}`, import.meta.url), "utf8");

const tally = createTally({ store: memoryStore() });
await tally.tell({
  accounts: [{ name: "Everyday" }, { name: "Savings", kind: "savings", ledger: false }],
  // An `everyday` category (groceries, say) is never taken for a subscription, even when a shop's bill repeats.
  categories: [{ name: "Groceries", everyday: true }],
  rules: [
    { id: "own", when: { name: "own transfer" }, then: { kind: "Move", to: "Savings" } }, // moves are never subscriptions
    { id: "salary", when: { name: "acme", direction: "in" }, then: { kind: "Earn", category: "Salary" } },
    { id: "spend", when: { direction: "out" }, then: { kind: "Spend", category: "@merchant" } },
  ],
  categoryRules: [{ pattern: "market|prisma|lidl", category: "Groceries" }],
});
await tally.import(csv(file("everyday.csv"), { account: "Everyday", date: "Booking date", amount: "Amount", text: "Counterparty", dateOrder: "dmy", decimal: "," }));

// run() finds payments to one merchant about a month apart, at least 3 months running, at about the same amount.
// "Stopped" is judged from the last imported line, so an old statement works too.
await tally.run();

for (const r of await tally.recurring.list())
  console.log(`${r.name.padEnd(24)} ${r.amount.toFixed(2).padStart(8)}  next ${r.nextDate}  (${r.status})`);
// Mark one as tracked, or dismiss it: tally.recurring.set(id, { status: "active" | "dismissed" })
