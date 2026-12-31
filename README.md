# tally-sdk

**Bank statements in, what your life really costs out.** A statement says 90.00 left your account. It doesn't say that two friends owe you 60.00 of it, that the 500.00 below it only went to your own savings, or that the 30.00 coming in is a friend paying you back and not income. tally-sdk works that out, so each payment counts once, at what it cost *you*.

It is a TypeScript library with no UI: use it in a script, an agent or your own app. It is the core of the tally app.

## What it does

- **Reads any bank's files.** Name the columns of a CSV, or use a ready reader: Revolut, Wise, S-Pankki, Alipay, WeChat Pay, China Merchants Bank. Importing a file twice adds nothing.
- **Files payments by your rules.** Rules and categories are your data, not code. A payment no rule covers waits for you instead of being guessed, and you can undo decisions.
- **Counts your real cost.** It pairs transfers between your own accounts, takes off refunds, counts your half of a joint account, splits a bill with friends and matches the money they send back.
- **Reports each month.** Income, spending by category, saved and kept, in one home currency. The parts always add up to the total, to the cent.
- **Finds what repeats.** Subscriptions, rent and other monthly payments, and when each charges next. Balances and net worth too.
- **Keeps the data where you want.** In memory, in a folder on your own computer, or on Cloudflare. Each person has a SQLite database of their own.
- **Comes with a server if you need one.** A JSON API with bank sync, receipt reading, sign-in, backups and tools for AI apps. The same one runs in Node, in Bun and on Cloudflare.

## Install

Not on npm yet: pin a [release](https://github.com/Alimjan2013/tally-sdk/releases), because `main` can change at any time.

```jsonc
// package.json
"dependencies": { "@is-ali/tally-sdk": "github:Alimjan2013/tally-sdk#vX.Y.Z" } // the newest release's tag
```

It ships TypeScript source, so it needs something that reads TypeScript: Bun, Vite, Wrangler, tsx, or [Next.js with one setting](docs/guide.md#nextjs).

## Quick start

Two bank exports to a monthly report, with no database. This is [`examples/quick-start.ts`](examples/quick-start.ts): clone the repo, then `bun install && bun examples/quick-start.ts`.

```ts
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
```

It prints:

```
own transfers paired: 3
October: income 3200, spending 1412.43, saved 0
  Housing: 950
  Groceries: 242.95
  Electronics: 129
  Subscriptions: 65.98
  Transport: 24.5
to review: 2026-11-21 MATTI VIRTANEN 30
```

The last line is money from a friend that no rule explains. [`examples/split-bill.ts`](examples/split-bill.ts) splits the dinner it belongs to and books it as a repayment. [`examples/subscriptions.ts`](examples/subscriptions.ts) finds the monthly payments.

To keep the data, [swap the store](docs/guide.md#keep-the-data); nothing else changes.

## Read more

| | |
|---|---|
| [Guide](docs/guide.md) | every method, rules, reports, splits, currencies, storing data |
| [Server](docs/server.md) | running it, sign-in, many people, shared event pages, AI apps, settings |
| [Cloudflare](docs/cloudflare.md) | the server on Workers and Durable Objects |
| [From 0.x to 1.0](docs/upgrading.md) | what changed and what to do about it |
| [How it works](docs/architecture.md) | for changing the SDK: the pipeline, the folders, reads and writes |

| Import from | What you get |
|---|---|
| `@is-ali/tally-sdk` | `createTally`, `memoryStore`, the money math and the types; safe in a browser |
| `@is-ali/tally-sdk/sources` | `csv` and the bank file readers; safe in a browser |
| `@is-ali/tally-sdk/node` | keep it in a folder: `openFolder` for the data, `openServer` for the whole server |
| `@is-ali/tally-sdk/cloudflare` | the same on Cloudflare |
| `@is-ali/tally-sdk/auth` | optional sign-in for any server |
| `@is-ali/tally-sdk/server` | the server without a platform, for an adapter of your own; `aiAsker`, a model that helps file payments |
| `@is-ali/tally-sdk/sqlite` | the store, for a SQLite driver of your own; reading and writing backups |
| `@is-ali/tally-sdk/testing` | the tests an adapter or a store of your own has to pass |
| `@is-ali/tally-sdk/plugins/notion-mirror` | optional read-only copy to Notion |

Anything else is internal and can change in any commit.

## Releases

What changed in each version: [CHANGELOG.md](CHANGELOG.md). How a version is made: [docs/releasing.md](docs/releasing.md). An app pins one version and moves to a newer one in its own pull request, so a change here reaches it only when that merges.

## License

MIT
