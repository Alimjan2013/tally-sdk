# Guide

Everything you can do with a tally. New here? Start with the [quick start](../README.md#quick-start).

- [The loop](#the-loop) · [All methods](#all-methods)
- In: [bank files](#bank-files), [rules](#rules), [an account you bring in later](#an-account-you-bring-in-later)
- Out: [the monthly report](#the-monthly-report), [currencies](#currencies), [balances](#balances), [subscriptions](#subscriptions-and-monthly-payments)
- With others: [split a cost](#split-a-cost-and-settle-up), [deposits](#deposits-and-advances), [a joint account](#a-joint-account), [a group's costs](#split-a-groups-costs)
- [Undo and fix mistakes](#undo-and-fix-mistakes) · [Keep the data](#keep-the-data) · [Next.js](#nextjs)

## The loop

1. `tell` it your accounts, rules and categories. It changes only what you give.
2. `import` bank lines. It returns `{ created, skipped, errors, unread, ids }`: `errors` could not be saved (import them again), `unread` have no import id, real date or amount, `ids` are the new rows.
3. `run()` decides: values for foreign lines, your rules, transfers, waiting receipts, shared events, settle-up, the model step, monthly payments. `changed` in its answer lists the rows it decided something about.
4. `report(month)` gives the numbers; `rows.list()` gives the rows, each with `needsReview: true` if it waits for you.

The model step files rows only from your own history, unless you give it a model: `createTally({ store, ask: aiAsker({ apiKey }) })`, with `aiAsker` from `@is-ali/tally-sdk/server`. It sends the AI model only payments to shops that neither a rule nor your history files: the bank's text, what was bought when the bill says it (`item`, without long numbers), a linked receipt's name, the amount, the account and the date. Payments to people are never sent.

Personal details are swapped for placeholders (`<PERSON_1>`, `<NUMBER_1>`) in every text that goes to an AI model, and put back in the answer: your people's names and aliases, emails, phone numbers, addresses, and account, card, order and booking numbers. Shops, items, amounts, dates and a card's last four digits stay. A name you haven't told tally, or an address written in an unusual way, can get through; receipt photos and PDFs are sent as they are. An asker of your own gets the names as its last argument (`names`) and has to do this itself.

Days start at midnight where you live: `tell({ timeZone: "Europe/Paris" })`, UTC until you say. It is saved, so travelling doesn't move "today".

## All methods

On the tally itself: `tell`, `import`, `run`, `report`, `undo`, `step` (one pipeline step), `know` (what you told it) and `today` (the date where you live). The rest is grouped:

| Group | Methods |
|---|---|
| `tally.rows` | `list({ from?, to? })`, `get(id)`, `update(id, patch)`, `add({ account, date, name, amount })`, `remove(ids)`, `alreadyHave(lines)` |
| `tally.categories` | `list()`, `save(name, role)`, `rename(from, to)` |
| `tally.rules` | `list()`, `save(rule)`, `delete(id)`, `items()`, `setItem(id, { on?, move?, words? })`, `moveWord(id, word, category)`, `offer(rowId)`, `decline(merchant)` |
| `tally.accounts` | `list()`, `save(account)`; for one you bring in later: `open(name, currency)`, `questions(name)`, `answer(name, answers)`, `previewStart(name)`, `start(name)`, `stop(name)`, `received(name, { source, from, to }, {})`, `nameFor(name, currency)` |
| `tally.balances` | `summary(today?)`, `addSnapshot({ account, balance, date? })`, `owe({ bank, owed, date?, missed? })`, `paidTo(ids, bank)`, `saveLoans(loans)`, `archiveSnapshot(id, archived)`, `fromStatement(found)`, `history(from)` |
| `tally.joint` | `questions()`, `answer(rowId, "me" \| "partner" \| "shared")` |
| `tally.people` | `list()`, `create(input)`, `update(id, input)`, `joint(months?)`, `get(id)`, `names()`, `merge(id, into)`, `split(id)` |
| `tally.places` | `list()`, `answer(ids, answer)`, `returned(id, was)` and `even(personId, { category })` (give `{ batch }`), `undo(batch)` |
| `tally.debts` | `balances()` (each person: what they owe you), `list()`, `split(rowId, { people, myWeight })`, `splitOf(rowId)`, `assign(rowId, personId)`, `add(personId, amount, note)`, `writeOff(personId, { category, amount? })`, `remove(id)` |
| `tally.trips` | `list()`, `create(input)`, `update(id, input)`, `delete(id)`, `tag(tripId, rowIds)`, `split(tripId, { people, myWeight })` |
| `tally.receipts` | `save(request)`, `remove({ ledgerRow?, receiptId? })`, `restore(itemIds)`, `link(receiptId, rowId)` (gives `{ row, batch }`; `batch` undoes it), `ofRow(rowId)`, `get(receiptId)` (also one still waiting; `null` when there is none), `waiting()`, `linkedItemIds(rowId)`, `sameSaved(date, total)`, `alike(date, total, { store })` (the saved receipts that look the same) |
| `tally.recurring` | `list()`, `set(id, change)`, `summary()` (cost a month and a year, what comes next, new prices, quiet ones) |
| `tally.decisions` | `suggestions()`, `recent()`, `undo(decisionId)` |

The verbs mean the same everywhere:

- `create` / `update`: things with an id (people, events).
- `save`: adds, or replaces by name or merchant (accounts, categories, rules, receipts). An account keeps the fields you leave out.
- `add`: an entry in a ledger.
- `remove`: takes something back; it can be restored or undone. `delete`: gone.

The main entry also has the money math a screen needs: `myAmount`, `isExpense`, `categoryParts`, `roundParts`, `rowNameFor`, `namedOn` and more.

## Bank files

**Any CSV.** `csv(text, { account, date, amount, text })` takes the names of the columns. It reads comma, semicolon and tab files. Options:

| Option | For |
|---|---|
| `dateOrder: "dmy"`, `decimal: ","` | how the file writes dates and numbers |
| `amountOut` | files with two columns: `amount: "Credit", amountOut: "Debit"`, both positive |
| `currency`, `notes` | a currency column; a message or reference (rules match it with `notesIncludes`) |
| `delimiter` | when the header line doesn't show it |
| `onUnread: (line) => ...` | leave out lines it can't read and hear which |

It throws on a column that isn't in the header, an option it doesn't know, and (without `onUnread`) a line whose date or amount it can't read.

**A screen where a person picks the columns.** `guessColumns(text)` gives the file's `columns`, a `guess` to pass on (`csv(text, { ...guess, account })`) and `unsure`: what to check first, such as `"dateOrder"` when every date reads both ways.

**Known files.** `detectSource(fileName, text)` recognises a Revolut, Wise or S-Pankki statement, an Alipay or WeChat Pay bill, or a China Merchants Bank PDF; its `doParse(text)` needs no columns. All of this runs in the browser too.

- **Alipay and WeChat Pay** (`parseAlipay`, `parseWechat`): the bills for personal reconciliation (用于个人对账), as decoded text. Top-ups, funds and card repayments are left out, a refund goes against its purchase, and `paidWith` says which card or balance paid.
- **PDF statements**: read the words with any PDF library and pass them to `pdfWords([{ page, x, y, text }])`; the text it gives is a statement file like any other.
- **China Merchants Bank** (`parseCmb` for 招商银行交易流水, `parseCmbCard` for 招商银行信用卡对账单): the amounts have to lead from one balance to the next. On a card bill, repayments and instalment principal are left out, interest and fees are one line, and a line under a heading it doesn't know asks you what it is.

A bill that can't be read whole throws instead of importing half.

## Rules

The first rule that matches wins. A line no rule matches waits in `needsReview`.

- `when`: every field you set must hold. `name` (regex on the bank text, any case), `direction` (`"in"` or `"out"`), `account`, `notesIncludes` / `notesIs`, `currencyNot`. `{}` matches every line, money in too, so a catch-all for spending says `direction: "out"`.
- `then.kind`: `Spend`, `Earn` or `Move`.
- `then.category`: a name, or `"@merchant"` to look it up in `categoryRules` (regex to category).
- `then.review`: `true`, or `"noCategory"` to ask only when no category was found.
- `then.skip: true`: keep such lines out for good.

A **Move** is money that doesn't count as spending:

| `to` | Meaning |
|---|---|
| none | between two accounts you import: `run()` pairs the sides (same amount, within 4 days); a side with no partner waits for you |
| `"<account>"` | saving into an account you don't import: tell it as `{ name, kind: "savings", ledger: false }` |
| `"person"` | to or from someone |

**What you tell about a category**, with `categories.save(name, role)` or in `tell({ categories })`: `everyday` (never taken for a subscription), `fixed` (repeats are listed as fixed costs, not subscriptions: rent), `apart` (its own line in reports) and `answer` (tally may file into it on its own as `gift`, `gift-in`, `refund`, `payback`, `move` or `other-spend`). Without an `answer`, tally asks you to pick; it never goes by a category's name.

## The monthly report

`report("2026-10")`, in plain numbers of your home currency:

| Field | |
|---|---|
| `income` | what you earned |
| `spending` | what it cost you: your share of each row, minus paybacks |
| `grossSpending`, `reimbursements` | before paybacks, and the paybacks |
| `byCategory`, `outsideCategories` | the parts of `spending`, largest first, and money paid back that belongs to no category |
| `saved` | net into savings and investments |
| `laidOut` | what left your accounts for other people, minus what came back |
| `kept` | income − spending: what the month left you. Below 0 when it cost more than it brought in; money taken out of savings doesn't change it |
| `waiting` | money in that nothing explains yet; in none of the other numbers |
| `needsReview` | how many lines wait for you |

Amounts are positive in a report; on a row, money out is negative. What a row cost you is `myAmount(row)`: amount × your share, rounded to whole cents once, so the parts always make the total. Money with a person counts in `laidOut` until it comes back or you say what it was (`places.answer`); rows and reports then show that answer. Money that went out and came back the same day, to a person or through a joint account, was a mistake and counts as nothing. Later than that, `places.list().returned` asks whether it was a mistake, a loan or a payback (`places.returned`). To show rounded parts under a rounded total, use `roundParts(parts, 1)`.

## Currencies

Every total is in one home currency: `tell({ currency: "SEK" })`, EUR if you never say. Set it before your first import; after that, changing it throws.

- A line in your home currency, or with no currency, counts as it is.
- A line in another currency counts at what it cost you, worked out from your own conversions. On an account you keep in that currency (`accounts: [{ name, currency: "CNY" }]`) it uses that day's ECB rate.
- Otherwise it waits for review until you give its value: `rows.update(id, { amountHome })`. `run()` returns how many wait as `noHomeValue`.

Balances, net worth and receipt prices use that day's ECB rate (frankfurter.dev). `know().currency` reads your currency back.

## Balances

`balances.addSnapshot({ account: "Everyday", balance: 1240.5 })` says what the bank shows today. From then on imported rows move it, and `balances.summary()` gives each account's balance and your net worth. A later reading also keeps what tally `expected` and the `gap`, which shows a missing import.

**What you owe a bank.** `balances.owe({ bank: "浦发银行", owed: 3000 })` says what you still owe it in all: its cards, the instalments not on a bill yet, and its loans. Buying with the card raises it, paying it off lowers it, and your net worth has it as a balance below 0. Only what you buy is spent, never the repayment.

- `summary.unknown` lists the banks and accounts nobody gave a number for. They are left out of your net worth, not counted as 0.
- Say it again later and `missed: { name: "Interest", category: "Fees" }` books what you owe beyond what tally expected as spent.
- A repayment that doesn't name its bank goes to the likely one. `summary.unnamed` lists those, `paidTo(ids, bank)` puts one right, and `places.undo(batch)` takes that back.
- Today the purchases and repayments are read from Alipay, WeChat and China Merchants Bank files.

**A loan with set payments.** `balances.saveLoans([{ name: "Van", payments: [{ month: "2027-06", amount: 4500 }], repaid: 0, savedIn: [{ account: "Rainy Day", upTo: 3000 }] }])` keeps the plan. `summary.loans` then says what is repaid, what is put by (the balance of those accounts, all of it or up to an amount), and what to put by each month to have every payment ready. It is a plan only: no balance, spending or net worth changes, and `repaid` is yours to say.

## Subscriptions and monthly payments

See [`examples/subscriptions.ts`](../examples/subscriptions.ts). `run()` finds payments to one merchant about a month apart, at least 3 months running, at about the same amount. `recurring.list()` gives each with its `nextDate` and `status`: `"suggested"` until you mark it `"active"` (a price change is then flagged) or `"dismissed"`. One it missed, mark yourself from any of its payments: `recurring.setFor(rowId, { status: "active", every: "month" })`. When the bank starts printing another name for one, it comes back as `"suggested"` with `also` (the old name) for you to confirm.

Payments that come once a year (a domain, an insurance) are found too, from the second one on, when they are about a year apart and everything paid to that merchant is. `every` is `"month"` or `"year"`. In `recurring.summary()`, `charge` is what the next one costs you and `monthly` is that spread over the year, so the totals count both kinds. This needs more than a year of history.

Rent counts too. A category you mark `everyday` (groceries, say) never does.

## Split a cost and settle up

See [`examples/split-bill.ts`](../examples/split-bill.ts): a dinner shared three ways, and one friend's part coming back.

1. `people.create({ name, aliases })`. `aliases` are how their name shows in your bank text.
2. `run()`, then `debts.split(rowId, { people: [{ personId, weight: 1 }], myWeight: 1 })`. The row now costs you only your part.
3. `run()` again whenever new money is in. It books a repayment when the bank text names the person and the amount is about what they owe. An equal amount with no name, or far more than they owe, is only suggested (`decisions.suggestions()`): it can be a shop's refund. Money out to a person you owe is booked as paying them back in the same way, and a refund of a cost you split is split like that cost.

`debts.balances()` gives what each person owes, with the entries behind it. `debts.assign(rowId, personId)` books a repayment by hand, `debts.add(personId, amount, note)` writes down an IOU with no bank row, and `debts.remove(id)` takes an entry back.

`debts.splitOf(rowId)` reads a split for an edit form. While a payment is split or booked to someone, its kind and share can't be changed on their own: change the split (`people: []` takes it off) or remove the entry. A repayment already booked stays booked when you change the split.

### Deposits and advances

Money you expect back works the same way. Add the landlord or company as a person (`relation: "other"`) and `debts.assign` the payment: it counts 0 and they owe you. Assign the refund when it comes.

If only part comes back, `debts.writeOff(personId, { category })` turns what they kept into your cost, on the deposit's row and in its month. Give `amount` to write off less. On a split row it raises your share instead; an IOU with no bank row is only cleared. `debts.remove` on its entry undoes it.

### A joint account

What it pays is half yours (its `share`).

- Sometimes it only fronted a cost for one of you, who then puts the money back. `joint.questions()` lists those payments with the likeliest answer in `by`; `joint.answer(rowId, whose)` settles one.
- A shared cost you paid yourself counts half once the joint account pays you back.
- `people.joint(months?)` says who keeps it going: what `you` and your `partner` put in for the two of you, what it `spent` on you both, and what came in from elsewhere (`unknown`, `other`). Money sent by mistake, and a cost of only one of you, is in none of them; in minus `spent` is what the balance changed by. `cards` lists top-up cards it can't place, or that your accounts say are yours: put the card in that person's `aliases`.
- When you split a joint payment with friends, `myWeight` is the two of you together: 2 when you were both there.

### Split a group's costs

When everyone in a group pays for things (a trip, a shared flat), pure functions do the math in whole cents, with no storage:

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

Split by `weights` (1 = an equal part), fixed `amounts`, or receipt `items` (a discount is a negative item). Spare cents go one each, starting with whoever paid. Each cost keeps its own people, so someone joining later never changes old costs.

`ownerRows` puts your part on the rows you paid and returns the rest as `onSettleOut`, for your settle-up transfer. So your part of a friend's dinner shows under the category of the row you paid (say, the hotel): the price of never having a cost without a bank row.

To let friends add costs themselves, see [shared events](server.md#shared-events).

## An account you bring in later

Until tally knows an account, money you sent there counted when it left. To bring the account in without counting anything twice:

1. `accounts.open(name, currency)`: its lines are kept and decided, but in no total.
2. Import its files, and say which days each covers: `accounts.received(name, { source, from, to }, {})`.
3. `accounts.questions(name)` lists what only you can say (which category each type on the bill is, what a red packet is to you), likeliest first. `accounts.answer(name, { [id]: category })` keeps the answers as rules; `null` means ask about each line.
4. `accounts.previewStart(name)` shows each month before and after.
5. `accounts.start(name)` counts the account from the first day all its files cover, and turns your transfers to yourself into moves. `accounts.stop(name)` puts everything back.

## Undo and fix mistakes

- **A decision.** `rows.update` returns the row with a `batch`; `run()` returns `changed` as `{ id, batch, step }`. `undo(batch)`, or a list of them, takes it back. After undoing what a rule filed, delete the rule too, or the next `run()` files it again. An undo is refused while a later split or debt rests on it.
- **A split.** `debts.split` returns `before`; `debts.split(rowId, before)` puts it back. `trips.split` returns `before` too, a list of `{ id, split }`: do that for each.
- **A file in the wrong account.** `rows.remove(ids)` takes its lines back, and importing them again brings them in as new. `undo` of its `batch` restores them until then. A line the bank sync sends again comes back too; to keep one out, use a rule with `skip`.
- **A payment no file has** (cash): `rows.add`, then `run()`.

## Keep the data

```ts
import { createTally } from "@is-ali/tally-sdk";
import { openFolder } from "@is-ali/tally-sdk/node"; // Node 22.13 or newer, or Bun

const folder = openFolder("./my-money"); // made when it isn't there
const tally = createTally({ store: await folder.store("00000000-0000-4000-8000-000000000001") });
// ... tell, import, run, report ...
await folder.close();
```

Each person has a ledger of their own, a SQLite file named by an id you choose: any UUID in small letters. There is no database to install. With more than one person, take the id from your [sign-in](server.md#sign-in), never from the request.

This keeps the books and makes no backups. `openServer` on the same folder adds those, with bank sync and the JSON API: see [server](server.md#run-it).

Another SQLite driver? `openSqlite(db)` from `@is-ali/tally-sdk/sqlite` takes anything with `query` and `batch` (`Db`). A store of another kind has two methods, `load` and `apply`; `storeContract` from `@is-ali/tally-sdk/testing` tells you whether it is right.

## Next.js

In `next.config.ts`, set `transpilePackages: ["@is-ali/tally-sdk"]`. A server route that opens a folder needs the Node.js runtime, not Edge, and one server process.
