# tally-sdk

The finance core behind [tally](https://github.com/Alimjan2013/tally): it reads bank lines, decides what each one is with rules that are a user's own data, and works out what every row cost you after shares, refunds and debts. It has no UI: use it from a script, an agent or your own app, keep data in memory or in Postgres (Neon, or PGlite in a local folder), and add the ready-made Cloudflare Worker when you want an HTTP API.

Nothing personal is in the code. Accounts, people, merchants, categories and rules are rows a user adds, and a new user starts empty.

## Use it

```jsonc
// package.json of your app
"dependencies": { "@is-ali/tally-sdk": "github:Alimjan2013/tally-sdk#v0.1.0" }
```

Not on npm yet. Pin a [release](https://github.com/Alimjan2013/tally-sdk/releases); `main` can change at any time.

### Quick start: bank CSVs to a monthly report

No database, no bundler: this runs as it is (`bun examples/quick-start.ts`; the sample files are in `examples/data`). Any bank works: tell `csv` which columns hold what.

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
console.log(`own transfers paired: ${run.transfers.linkedPairs}`);

const oct = (await tally.report("2026-10"))!;
console.log(`October: income ${oct.income}, spending ${oct.spending}, saved ${oct.saved}`);
for (const c of oct.byCategory) console.log(`  ${c.category}: ${c.amount}`);

// What tally wasn't sure about: here the 30.00 from a friend in November (see split-bill.ts).
for (const r of await tally.rows.list()) if (r.needsReview) console.log(`to review: ${r.date} ${r.name} ${r.amountHome}`);
```

It prints October's income (3200), spending (1412.43) by category, the three own transfers paired, and the one line it left for you: 30.00 from a friend, which [Split a cost](#split-a-cost-and-settle-up) books as a repayment.

`csv` reads comma, semicolon and tab files (it looks at the header line, or pass `delimiter`) and also takes `dateOrder: "dmy"`, `decimal: ","`, a `currency` column, an `amountOut` column for files that split money in and out (a Debit/Credit file: `amount: "Credit", amountOut: "Debit"`, both written as positive numbers), and a `notes` column (a message or reference; rules match it with `notesIncludes`). A column name that is not in the header, or an option it doesn't know, throws with the header it found. So does a line whose date or amount it can't read (a wrong `dateOrder`, a total at the end); pass `onUnread: (line) => ...` to leave such lines out and hear which. Importing the same file again adds nothing. `tally.rows.list()` lists the rows as decided, and `tally.undo(batch)` takes a decision back.

For a screen where a person picks the columns, `guessColumns(text)` (also in `/sources`) gives the file's `columns`, a `guess` to pass on (`csv(text, { ...guess, account })`) and `unsure`: what to have checked first, such as `"dateOrder"` when every date reads both ways (03/04/2026). `detectSource(fileName, text)` tells whether it is a Revolut, Wise or S-Pankki statement, an Alipay or WeChat Pay bill, or a China Merchants Bank PDF (account or credit card), whose `doParse(text)` needs no columns. All of it runs in the browser too.

**Alipay and WeChat Pay.** `parseAlipay` and `parseWechat` read the bills both apps export for personal reconciliation (用于个人对账), as decoded text; the layouts come from public descriptions of them, and a bill that can't be read whole throws instead of importing half. Top-ups, funds and credit card repayments are left out, a refund goes against its purchase, and `paidWith` says which card or balance paid. Through the Worker, `POST /api/import/preview` lists those cards, so lines paid with a card whose own statement is already in tally can be left out.

**A statement that is a PDF.** Read its words with any PDF library, on the device it is on, and pass them with where they stand to `pdfWords([{ page, x, y, text }])`: the text it gives is a statement file like any other. `parseCmb` reads China Merchants Bank's 招商银行交易流水 this way. Each amount has to lead from one balance to the next, or it throws. Lines paid through Alipay or WeChat say so in `paidWith`, because those apps' bills have them too, and the Worker's import leaves them out. Paying off a credit card is a move. `parseCmbCard` reads the same bank's monthly credit card bill (招商银行信用卡对账单), and its lines have to lead from the last bill's amount to this one's. What was bought counts on its day; repayments and the principal of instalments are left out, interest and fees are one line a bill, and cashback comes off what the card costs. A line under a heading it doesn't know asks you what it is, and the import preview says how many lines were left out (`leftOut`). After the import, a line that is on a wallet's bill too steps back, and the import preview says which months have no bill yet (`missing`).

**Bills you bring yourself, every month.** No bank sync tells you that one is missing, and the month then looks too cheap. From the 1st, the Worker's daily check opens a notice (`bills_missing`, in `GET /api/inbox`) for an account that counts, with the bills last month still lacks; it goes when they are in (`POST /api/import/finish` looks again) or when you dismiss it for that month. A monthly card bill is asked for only once it exists.

**An account you bring in later.** Money you sent to an account tally didn't know was counted when it left. `accounts.open(name, currency)` makes that account waiting: its lines are kept and decided, but in no total. tally files none of them by a category it guessed: `accounts.questions(name)` lists what only you can say (which of your categories each type on the bill is, what a red packet is to you), with the likeliest one of your categories to show first, and `accounts.answer(name, { [id]: category })` keeps your answers as rules, for later bills too (`null`: ask about each line). It counts only after that. `accounts.previewStart(name)` gives each month before and after, `accounts.start(name)` counts the account from the first day all its files cover and turns your transfers to yourself into moves, and `accounts.stop(name)` puts everything back. Tell `accounts.received(name, { source, from, to }, {})` which days each file covered.

### What a tally can do

Besides the loop above (`tell`, `import`, `run`, `report`, `undo`, plus `step` for one pipeline step and `know` for what you told it), everything is grouped by what it is about:

| Group | Methods |
|---|---|
| `tally.rows` | `list({ from?, to? })`, `get(id)`, `update(id, patch)`, `add({ account, date, name, amount })`, `remove(ids)`, `alreadyHave(lines)` |
| `tally.categories` | `list()`, `save(name, role)`, `rename(from, to)` |
| `tally.rules` | `list()`, `save(rule)`, `delete(id)`, `items()`, `setItem(id, { on?, move? })`, `learn(rowId)` |
| `tally.accounts` | `list()`, `save(account)`; for one you bring in later: `open(name, currency)`, `questions(name)`, `answer(name, answers)`, `previewStart(name)`, `start(name)`, `stop(name)` |
| `tally.balances` | `summary(today?)`, `addSnapshot({ account, balance, date? })`, `archiveSnapshot(id, archived)`, `fromStatement(found)`, `history(from)` |
| `tally.joint` | `questions()`, `answer(rowId, "me" \| "partner" \| "shared")` |
| `tally.people` | `list()`, `create(input)`, `update(id, input)`, `joint(months?)` |
| `tally.debts` | `balances()` (each person: what they owe you), `list()`, `split(rowId, { people, myWeight })`, `splitOf(rowId)`, `assign(rowId, personId)`, `add(personId, amount, note)`, `remove(id)` |
| `tally.trips` | `list()`, `create(input)`, `update(id, input)`, `delete(id)`, `tag(tripId, rowIds)`, `split(tripId, { people, myWeight })` |
| `tally.groups` | `list()`, `create(input)`, `update(id, input)` |
| `tally.receipts` | `save(request)`, `remove({ ledgerRow?, receiptId? })`, `restore(itemIds)`, `link(receiptId, rowId)`, `ofRow(rowId)`, `waiting()`, `linkedItemIds(rowId)`, `sameSaved(date, total)` |
| `tally.recurring` | `list()`, `set(id, change)` |
| `tally.decisions` | `suggestions()`, `recent()`, `undo(decisionId)` |

`tell` and `accounts.save` change only what you give: an account you name again keeps the rest. `import` returns `{ created, skipped, errors, unread, ids }`: `errors` are lines that could not be saved (import them again), `unread` are lines it left out because they have no import id, real date or amount, `ids` are the new rows.

A file put in the wrong account: `rows.remove(ids)` takes its lines back, as if they were never imported, and importing them again brings them in as new. It returns a `batch`; `undo(batch)` puts the lines back, until they are imported again. A payment no file has (cash) goes in with `rows.add`, and `run()` decides it like any other. A line the bank sync sends again comes back too, because the bank still says it happened; to keep one out for good, use a rule with `then: { skip: true }`.

**Undo.** `rows.update` returns the row with a `batch`, and `undo(batch)` takes that change back: what was decided before speaks again. It is refused while a split or a debt made later rests on the share or kind it gave. `run()` returns `changed`, the rows it decided something about, as `{ id, batch, step }`: after a new rule, that is what it filed. `undo` takes one batch or a list, which goes back together. Delete the rule too, or the next `run()` files them again. `debts.split` returns `before`, the split (or share) the row had; `debts.split(rowId, before)` puts it back. `debts.splitOf(rowId)` reads a split for an edit form: each person's weight and amount, your weight and your part. A repayment that `run()` booked meanwhile stays booked; `debts.remove(id)` takes it off.

**A joint account.** What it pays is half yours (its `share`). Sometimes it only fronted a cost for one of you, who then puts the same amount back in: `joint.questions()` lists those payments with the likeliest answer in `by`, and `joint.answer(rowId, whose)` settles one. Put in for the other one, it becomes money they owe. The other way round needs no answer: a shared cost you paid yourself counts half once the joint account pays you back, and a shop's money into the joint account is a refund. A joint payment split with a friend is split whole: `myWeight` is the two of you together, so 2 when all three of you were there.

**Balances.** `balances.addSnapshot({ account: "Everyday", balance: 1240.5 })` says what the bank shows today; from then on every imported row moves it, and `balances.summary()` gives each account's balance and your net worth. The first reading turns tracking on for that account. Each later one also keeps what tally `expected` and the `gap`, which shows a missing import.

The verbs mean the same everywhere: `create` / `update` for things with an id (people, trips, groups); `save` adds or replaces by its name or merchant (accounts, categories, rules, receipts); `add` writes an entry in a ledger (a debt); `remove` takes something back and can be restored or undone (a row, a receipt, a debt entry); `delete` makes it gone (a trip, a rule).

### Rules in short

- `when`: every field that is set must hold; `{}` matches every line, money in too, so a catch-all for spending says `direction: "out"`. Fields: `name` (regex on the bank text, any case), `direction` (`"in"` or `"out"`), `account`, `notesIncludes` / `notesIs` (the `notes` column), `currencyNot`.
- `then.kind`: `Spend`, `Earn` or `Move`. `category` is a name, or `"@merchant"` to look it up in `categoryRules` (pattern, regex any case, to category).
- A `Move` with no `to` is money between two accounts you import: `run()` pairs the two sides (same amount, within 4 days) and a side with no partner waits for review. `to: "<account>"` is saving into an account you don't import (tell it as `{ name, kind: "savings", ledger: false }`); `to: "person"` is money to or from someone.
- `review: true` (or `"noCategory"`: only when no category was found) leaves the line in `needsReview`. A line no rule matches waits there too: tally never guesses.

### What a report says

**Home currency.** Every total is counted in one currency: `tell({ currency: "SEK" })` (any ISO 4217 code: "EUR", "SEK", "CNY", "USD", ...), "EUR" if you never say. Set it before your first import: once lines are counted in it, changing it throws. A line in your home currency counts as it is (a CSV with no currency column is in your home currency); a line in another currency counts by what it cost you, worked out from your conversions, or, on an account you keep in that currency (`accounts: [{ name, currency: "CNY" }]`), by that day's ECB rate, and otherwise waits for review (`run()` returns how many still wait as `noHomeValue`) until its value is known or you give it: `rows.update(id, { amountHome })`. Balances, net worth and receipt prices are converted into it with that day's ECB rates (frankfurter.dev), and every message tally writes (alerts, the monthly story, receipt replies) names it. `know().currency` reads it back, and the Worker's `GET /api/ledger` and `GET /api/month/:month` include it as `currency`. Each row carries it as `amountHome`.

`report(month)` gives `income`, `spending` (what it cost you: your share of each row, minus paybacks), `grossSpending` (before paybacks), `reimbursements`, `saved` (net into savings and investments), `net` (income minus spending), `laidOut` (money that left your own accounts for other people minus what came back: their part of costs you paid, and loans), `kept` (income minus spending, saved and laidOut: what stayed in your accounts), `byCategory` (largest first), `waiting` (money in that no rule or answer has explained yet: in none of the other numbers) and `needsReview` (how many lines still wait for you; `rows.list()` has them, each with `needsReview: true`). Amounts are plain numbers in your home currency, positive in a report; on rows, money out is negative. Moves between your accounts are in none of them.

### Split a cost and settle up

`bun examples/split-bill.ts`: a 90.00 dinner shared three ways, and a friend's 30.00 coming back.

```ts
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
```

Split after `run()` has the row, then `run()` again so settle-up sees the repayment. `debts.balances()` gives each person's balance with its entries. `debts.split` makes the row's share your part, so every report counts only what it cost you. `run()` then books money coming in against what someone owes: when the bank text names them (`aliases`) and it is about what they owe. An equal amount with no name, or far more than they owe, is only suggested (`decisions.suggestions()`), since it can be a shop's refund. While a payment is split or booked to someone, its kind and share can't be changed on their own; change the split (`people: []` takes it off) or remove the entry. `debts.assign(rowId, personId)` books one by hand, `debts.add(personId, amount, note)` writes down an IOU with no bank row, and `debts.remove(id)` takes an entry back.

A deposit or an advance you expect back works the same way: add the landlord or company as a person (`relation: "other"`) and `debts.assign` the payment, so it counts 0 and they owe you it; assign the refund when it comes. If only part comes back, `debts.writeOff(personId, { category })` turns what they kept into your cost on the deposit's row (in that row's month, in `category`), so totals stay sums of rows. On a split row it raises your share instead; an IOU with no bank row is only cleared. Give `amount` to write off less than all they owe. `debts.remove` on its entry undoes it.

### Split a group's costs

When everyone in a group pays for things (a trip, a shared flat), the pure functions in `@is-ali/tally-sdk` do the math in whole cents, with no storage:

```ts
import { groupBalances, settlePlan, ownerRows, type GroupCost } from "@is-ali/tally-sdk";

const costs: GroupCost[] = [
  { id: "hotel", cents: 48000, paidBy: "you", split: { by: "weights", weights: { you: 1, ana: 1, ben: 1 } } },
  { id: "shop", cents: 635, paidBy: "ana", split: { by: "items", items: [
    { name: "Fruit", cents: 250, members: ["you", "ana", "ben"] },
    { name: "Yogurt", cents: 385, members: ["ana"] },
  ] } },
];
const balances = groupBalances(["you", "ana", "ben"], costs); // net > 0: the group owes them
settlePlan(balances); // a short way to settle (re-pairs after any edit: show it, never book it)
ownerRows(balances[0].share, [{ id: "hotel-row", cents: 48000 }]); // your part on your own bank rows
```

A cost is shared by `weights` (1 = an equal part), fixed `amounts`, or receipt `items` (each shared equally by the people on it; a discount is a negative item). Spare rounding cents go one each, starting with whoever paid. Each cost keeps its own people, so someone joining later never changes old costs. `ownerRows` puts your part on the rows you paid, and returns what is left (`onSettleOut`) for your settle-up transfer, so totals stay sums of bank rows. On purpose, your part of a friend's dinner then shows under the category of the row you paid (say, the hotel): a trade-off for never having a cost without a bank row.

**Shared events (no-login page).** With the Worker, an event can be shared by link: friends add their own costs and payments without an account.

- Owner, signed in: `POST /api/events/:id/group {ownerName, count}` starts it (you plus placeholder people), `POST /api/events/:id/links {days?}` returns a link secret once (only its hash is stored), `POST|DELETE /api/events/:id/lock` makes the page read-only, `DELETE /api/events/:id/links` turns every link off. People, costs and payments: `/api/events/:id/members|costs|payments`.
- Guests: `/share` with the secret in the `X-Share-Token` header (the page keeps it in its URL fragment, so it never lands in a path or a log). Every query runs as the `tally_guest` Postgres role, which sees one event's people, costs, payments and log and nothing else, may write only the columns the page uses (never the owner's links to people or bank rows), and can't change a cost or payment that is a bank row. Guests can't change a cost that is the owner's bank row, remove people or rename the owner, and writes are capped per event per hour.
- Receipt scans: `POST /share/scan` (multipart, up to 3 JPEG/PNG/WebP photos, 4 MB each) reads a receipt with `OPENAI_API_KEY` and returns its store, date, total and items in cents for the page to split by item. Nothing is stored, not even the photo. Each link has a weekly allowance (`scansPerWeek` on `POST /api/events/:id/links`, default 10, 0 turns scans off) and all links of an owner share a daily cap (`SHARE_SCANS_PER_DAY`, default 30); both are counted in Postgres under a row lock. `GET /share` returns `scansLeft`, the owner's `GET /api/events/:id/group` returns `scansThisWeek`.
- Money to or from the owner stays a claim until the owner's bank shows it. Group data has its own tables; only the engine's `groups` step (before settle-up) touches the owner's ledger: it links costs the owner wrote down, and payments, to the one bank row that matches exactly (a friend's "you paid this" waits for the owner to pick the row), runs again right after a friend's change, puts the owner's part of the event on the rows they paid (and any rest on their transfers out to friends), turns friends' repayments into Moves with a person (never a personal debt), and gives a row back what it had when its cost goes. The owner can also pick rows by hand: `POST /api/events/:id/costs {factId, split}`, `PUT /api/events/:id/costs/:cid/row` and `.../payments/:pid/row`. A row split with people row by row stays out, and a row in an event can't be split or given to one person. Money in from someone who owes you both for the event and outside it is filed by itself only when the amount is exactly one of the two; otherwise it waits for your answer.
- Serve the page on its own host (not the app's origin, where the API token lives) and list it in `SHARE_ORIGINS` for CORS.

### Subscriptions and monthly payments

`bun examples/subscriptions.ts`:

```ts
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
```

Each payment is a merchant: `nextDate` is its last charge plus a month, `status` is `"suggested"` until you mark it `"active"` (tracked: a price change is then flagged) or `"dismissed"`. Rent and transport passes are monthly payments too; keep them out with an `everyday` category if you only want subscriptions.

To keep the data, swap the store; nothing else changes:

```ts
import { PGlite } from "@electric-sql/pglite";
import { openPostgres, pgliteDb } from "@is-ali/tally-sdk/postgres";

const pg = new PGlite("./my-money");           // Postgres in a local folder; on Neon use neonDb(url) in a Worker
const tally = createTally({ store: await openPostgres(pgliteDb(pg)) });   // brings the schema up to date first
// ... tell, import, run, report as above ...
await pg.close();                              // a script that leaves PGlite open never exits
```

PGlite is not a dependency of the SDK: `bun add @electric-sql/pglite` in your app.

`run()` runs the whole pipeline: home-currency values for foreign lines, your rules, transfer matching, waiting receipts, shared events (when the store keeps them), settle-up, the model step and recurring payments. The model step only files rows from your own history unless you give it a model: `createTally({ store, ask: aiAsker({ apiKey }) })` with `aiAsker` from `@is-ali/tally-sdk/worker`.

Entry points:

| Import | What | Where it runs |
|---|---|---|
| `@is-ali/tally-sdk` | the money math a UI needs (`myAmount`, `isExpense`, `categoryParts`, `roundParts`, `rowNameFor`, `namedOn`, ...), `memoryStore()`, the `Change` and `Store` types, and the types of everything the API returns | anywhere, including the browser (a test keeps database, AI and server code out of it) |
| `@is-ali/tally-sdk/postgres` | `openPostgres(db, userId?, { migrate? })` with `neonDb(url)` or `pgliteDb(pg)`: the store that keeps data, schema brought up to date on open (`migrate: false`: only checked, for a database another app looks after) | the Worker, Node or Bun |
| `@is-ali/tally-sdk/auth` | optional sign-in on the web's own `Request` and `Response`: `whoIsCalling`, `proxyAuth`, `tokenSession` (see "Sign-in") | any server: a Worker, Next.js, Node or Bun |
| `@is-ali/tally-sdk/worker` | `createWorker()`: the whole Worker (fetch, email and scheduled handlers); `aiAsker(ai)`: the model step on OpenAI | the Worker, Node or Bun |
| `@is-ali/tally-sdk/plugins/notion-mirror` | optional read-only copy to Notion | the Worker |

Nothing else is importable: anything not exported from these files is internal and can change in any commit.

A Worker in full:

```ts
import { createWorker } from "@is-ali/tally-sdk/worker";
import { mirrorToNotion } from "@is-ali/tally-sdk/plugins/notion-mirror"; // optional

export default createWorker({
  crons: { bankSync: "0 4,16 * * *", notionMirror: "0 2 * * 1" }, // match wrangler.toml; any other cron = monthly report + backup
  mirror: mirrorToNotion,
  routes: (app) => app.get("/privacy", (c) => c.html("...")),    // your own pages
});
```

A new day and month start at midnight where each person lives: `tell({ timeZone: "Europe/Paris" })`, or `PUT /api/settings`. It is saved, not taken from the device, so travelling doesn't move anyone's "today"; UTC until they say.

It serves the JSON API at `/api`, `POST /import/:bank` (statement CSV), `/bank/callback`, `/match`, `/backup(s)`, `/admin/users`, `/admin/logins`, `/admin/mirror-notion` and `/health`. Backups hold every user's rows, so `/backup(s)` and `/admin/*` take only the API token, never a signed-in account. `email` reads receipts sent to your Email Routing address; `scheduled` runs bank sync, the pipeline, net worth and the daily check per user, the Notion copy, and the monthly report and backup.

### Sign-in

The money code knows no accounts: `openPostgres(db, userId)` opens one person's tally, and the database keeps people apart. So any sign-in works. Whoever yours let in, `userForLogin` turns their account into an id:

```ts
import { neonDb, openPostgres, updateSchema, userForLogin } from "@is-ali/tally-sdk/postgres";

const db = neonDb(url);
await updateSchema(db);                      // once, when your server starts

const id = await userForLogin(db, account);  // { id, email?, emailVerified?, name? } from your sign-in
const tally = createTally({ store: await openPostgres(db, id) });
```

The account's `id` decides, never its email: anyone can sign up with an address that isn't theirs. An account nobody has seen before gets a new, empty tally, so there is no list of who may come in. Keep one store per person, not one for the whole server. `openPostgres(db)` without an id is for a tally with one person: once there are more it throws, so a forgotten id never opens someone else's data.

Had a tally before it had accounts? That data is the first user's. Link your own account to it **before** you first sign in: `linkLogin(db, accountId, OWNER_ID)`, or `POST /admin/logins {"login": "<account id>", "user": "<user id>"}` on the Worker with the API token (`GET /admin/users` lists the ids; add `"email"` if your provider hasn't verified it and you mail receipts in). Signed in already and found it empty? The same call moves you over, as long as you haven't put anything in the new one. `addUser(db, email)` makes a person ahead of time; the first account with that email, verified, opens it.

No sign-in of your own? `@is-ali/tally-sdk/auth` is the one the Worker uses, and it needs no framework. `env` is `{ NEON_AUTH_URL }` for accounts (Neon Auth), `{ API_TOKEN }` for one shared token, or both:

- `proxyAuth(env, request, "/sign-in/email")`: your route that passes sign-in, sign-out and password reset on to Neon Auth, so the cookie is your own site's. New accounts are made in Neon Auth, not here. Whoever can make one there can use your tally, with their own data; turn sign-up off there to keep it to people you know.
- `tokenSession(env, request)`: your route where a browser swaps the token for a cookie (POST) or ends it (DELETE).
- `whoIsCalling(env, request)`: `{ by: "session", user }`, `{ by: "token" }` or `null`. Give `user` to `userForLogin`. Call `whoIsCalling` on the server for every page and every write; it takes `{ method, url, headers }` too, where a framework gives you only the headers.

A write that another site sent is refused. For that the server must know its own address: behind a proxy, and in Next.js, set `PUBLIC_ORIGIN: "https://money.example"`. The cookies are `Secure`, so outside `localhost` you need https.

The package ships TypeScript source, not built JavaScript, so it needs a runtime or bundler that reads TypeScript (Bun, Wrangler, Vite, tsx, ...). In Next.js, set `transpilePackages: ["@is-ali/tally-sdk"]`, and `serverExternalPackages: ["@electric-sql/pglite"]` if you use PGlite. The schema is SQL text in `src/core/db/migrations.ts`, so a deploy carries it and applies it on start, with no file loading or bundler plugin.

## How it works

```
bank CSV / bank API (Enable Banking) / receipt photo or email
  source per bank format           src/sources, contract in src/spec/source.ts
  facts: lines as the bank said     src/core/ingest.ts
  one pipeline of deciders          src/core/pipeline.ts, pure steps in src/core/steps
    each returns changes: new judgments (newest wins, every one can be undone)
  a store applies them              src/core/store.ts (memory), src/core/db/postgres-store.ts
  project facts + judgments + things into rows   src/core/project.ts
  reports: every number is a sum of parts       src/core/report.ts
Postgres                            src/core/db, schema in src/core/db/migrations.ts
```

Each row gets one of three kinds: **Spend**, **Earn** or **Move** (a Move has a `to`: your own account, savings or investments, or a person). What a row cost you is `myAmount` = amount × your share, rounded to whole cents once (`src/core/report.ts`). Every total adds those whole cents, so the parts always make the total: in a month report, the `byCategory` amounts plus `outsideCategories` (money paid back that belongs to no category) are exactly `spending`. To show parts rounded (say to whole euros) under their total, `roundParts(parts, 1)` rounds them so they still add up to the rounded total.

| Folder | What's in it |
|---|---|
| `src/spec` | the Source contract (`SourceV1`) every bank reader follows |
| `src/sources` | `csv.ts` reads any bank's CSV with your column map; presets for Revolut, Wise and S-Pankki files, Alipay and WeChat Pay bills, and China Merchants Bank's PDFs |
| `src/core` | `tally.ts` (createTally), `store.ts` (Change, Store, memoryStore), rules, ingest, pipeline, report and share math, balances, debts, trips, receipts |
| `src/core/steps` | pipeline steps as pure functions, loaded core in, `{ summary, changes }` out: import, rules, receipts, groups, model, recurring (value in `fx.ts`, transfers in `match.ts`, settle in `debts.ts`); `row-change.ts` turns a row change into judgments |
| `src/core/ops` | what you can do with a tally besides the pipeline: rows and groups, receipts, balances, settings and rules, debts, decisions (monthly payments, learned rules, undo, Inbox suggestions). Each takes a `Ledger` (`load` + `write(changes)`) and `createTally` binds them all, so the Worker and a headless script call the same methods |
| `src/core/db` | Postgres: `postgres-store.ts` (the Store over Postgres), `core.ts` (`load`, `write(db, changes)`, `dbStore`), `neon-store.ts` (the Worker's tally: `createTally` on `dbStore(db)` plus the db handle and AI receipt reading); plus the migrations (`migrations.ts`: `0000_schema` is the whole schema, later changes are new numbered keys), their runner and backup |
| `src/worker` | `entry.ts` (createWorker: routes, email, cron), the Hono API (`api.ts` mounts one module per area in `routes/`), ingest wiring; sign-in is `src/auth.ts`, self-migrating schema |
| `src/plugins` | optional: `notion-mirror` (read-only copy to Notion) |
| `scripts` | `db-migrate.ts` and `seed-demo.ts`, run by hand with `DATABASE_URL` set |

Reads and writes are kept apart:

- **Writes** (import, an answer, the pipeline) need the whole core, because deciding looks at all of it, and apply changes. Hosted Postgres bills or caps the bytes it sends and a core is a few MB, so it is read whole once and after that only the rows written since are read (`loadSince` in `src/core/db/core-store.ts`; the counts are checked, and deleted rows mean a whole read).
- **Reads** don't project the core again. `src/core/db/read-model.ts` saves the projected rows (`read_rows`) and the report (`read_state`) together with a *stamp* of the core they came from (row counts and newest times of facts, judgments and things). A read fetches the stamp first. The Worker that built the read side for that stamp answers from memory; another one reads the summary and the rows it wants; if the stamp moved (any writer, also a cron, the demo reset or hand-written SQL), it rebuilds once. `GET /api/month/:month` returns one month's rows plus every month's totals; `GET /api/ledger` reads a date range the same way and has an `ETag`: send it back in `If-None-Match` and an unchanged ledger is an empty 304.
- **Lists** the app reads on open (Inbox, balances, subscriptions, people, trips, accounts, rules, groups) are saved answers too (`read_views`, `src/worker/views.ts`), each valid for one stamp and one day (next charges and balances depend on today). A list read is one round trip.
- **Warming:** after a write from the app (in the background, `waitUntil`) and after the cron's bank import, the Worker builds the rows and every list for the new core, so opening the app after new rows came in is still a lookup.
- **Between requests** a Worker keeps the last projected core per user (`src/core/db/core.ts`): requests that arrive together share one load, and after a write only the change is read. The loaded core is shared, so nothing may change it in place (tests freeze it to check).
- Bump `READ_MODEL_VERSION` (`src/core/db/stamp.ts`) when a change to projection, report or list code (`views.ts`) changes what they build: every read side is then rebuilt on its next read (saved lists also expire each day).

Multi-user: every table has `owner_id` with Postgres row-level security; each request runs as one user (`asUser` in `src/core/db/client.ts`). A new table needs `owner_id` and RLS too. What the database can't guard is checked in the Worker, with tests in `test/isolation.test.ts`: backups, receipt files in R2 (the key names the user), the bank's callback and sign-ins (`user_logins`).

## Environment (Worker)

`DATABASE_URL` (Postgres), `API_TOKEN` (bearer token for scripts; a browser swaps it once at `POST /api/session` for an HttpOnly cookie and never stores it), optional `NEON_AUTH_URL` (account sign-in through Neon Auth / Better Auth, each deployment brings its own), optional `PUBLIC_ORIGIN` (only when the Worker sits behind another address), `OPENAI_API_KEY` (receipt reading and the model step), optional `AI_CALLS_PER_DAY` and `AI_CALLS_PER_DAY_TOTAL` (calls to the model for one user, 100, and for everyone but the first user, 500: they run on your key), optional `RECEIPT_SENDERS` (the first user's own addresses for receipts by email; others use their account's verified address), Enable Banking keys for bank sync, an R2 bucket `BACKUPS`, optional `SHARE_ORIGINS` (the shared-event page's host). See `src/worker/context.ts`. Cookie sign-ins (account or token session) are refused for writes from any other origin, a sibling subdomain included.

## Develop

```sh
bun install
bun run typecheck     # also fails on unused imports and locals
bun run test          # vitest; database tests use PGlite in memory
bun run fallow        # dead code, duplication, complexity
```

`test/architecture.test.ts` holds the rules a check can catch (no UI, the main entry safe for browsers, plugins only wired in `worker/api.ts`, judgments never updated or deleted, migrations additive, docs match the repo).

## Releases

What changed in each version: [CHANGELOG.md](CHANGELOG.md). How a version is made: [docs/releasing.md](docs/releasing.md). An app pins one version and moves to a newer one in its own pull request, so a change here reaches it only when that merges.

## License

MIT
