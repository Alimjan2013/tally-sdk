// Two bank exports to a monthly report. Run: bun examples/quick-start.ts
import { readFileSync } from "node:fs";
import { createTally, memoryStore } from "@is-ali/tally-sdk";
import { csv } from "@is-ali/tally-sdk/sources";

const file = (name: string) => readFileSync(new URL(`data/${name}`, import.meta.url), "utf8");

const tally = createTally({ store: memoryStore() });
await tally.tell({
  accounts: [{ name: "Everyday" }, { name: "Savings" }],
  // First match wins. `name` is a pattern (regex, any case) on the bank text.
  rules: [
    // Money between your own accounts: a Move with no `to`. run() pairs the two sides, so it never counts as spending.
    { id: "own", when: { name: "own transfer|transfer from everyday" }, then: { kind: "Move" } },
    { id: "salary", when: { name: "acme", direction: "in" }, then: { kind: "Earn", category: "Salary" } },
    { id: "interest", when: { name: "interest", direction: "in" }, then: { kind: "Earn", category: "Interest" } },
    // Only money out is spending. Money in that no rule names waits for you (needsReview) instead of being guessed.
    { id: "spend", when: { direction: "out" }, then: { kind: "Spend", category: "@merchant", review: "noCategory" } },
  ],
  // "@merchant" looks the category up here: pattern (regex, any case) -> category.
  categoryRules: [
    { pattern: "kiinteisto", category: "Housing" },
    { pattern: "market|prisma|lidl", category: "Groceries" },
    { pattern: "netflix|spotify|fitness", category: "Subscriptions" },
    { pattern: "nysse", category: "Transport" },
    { pattern: "ravintola", category: "Dining" },
    { pattern: "verkkokauppa", category: "Electronics" },
  ],
});

await tally.import(csv(file("everyday.csv"), { account: "Everyday", date: "Booking date", amount: "Amount", text: "Counterparty", notes: "Message", dateOrder: "dmy", decimal: "," }));
await tally.import(csv(file("savings.csv"), { account: "Savings", date: "Date", amount: "Amount", text: "Description" }));

const run = await tally.run();
console.log(`own transfers paired: ${run.transfers?.linkedPairs ?? 0}`);

const oct = (await tally.report("2026-10"))!;
console.log(`October: income ${oct.income}, spending ${oct.spending}, saved ${oct.saved}`);
for (const c of oct.byCategory) console.log(`  ${c.category}: ${c.amount}`);

// What tally wasn't sure about: here the 30.00 from a friend in November (see split-bill.ts).
for (const r of await tally.rows.list()) if (r.needsReview) console.log(`to review: ${r.date} ${r.name} ${r.amountHome}`);
