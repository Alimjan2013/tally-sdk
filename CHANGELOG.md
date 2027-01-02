# @is-ali/tally-sdk

## 3.3.0

### Minor Changes

- A balance check counts your transfers that only the other account shows so far, and names them (`detail.known`). ([#123](https://github.com/Alimjan2013/tally-sdk/pull/123))

## 3.2.1

### Patch Changes

- The Notion copy no longer makes the same pages again after two people were merged, and says when a page failed. ([#121](https://github.com/Alimjan2013/tally-sdk/pull/121))

## 3.2.0

### Minor Changes

- The Notion copy runs every day instead of every Monday. ([#120](https://github.com/Alimjan2013/tally-sdk/pull/120))

## 3.1.1

### Patch Changes

- Names are masked in more spellings: with or without accents, "ae" for "ä", WeChat's name in brackets, middle names. ([#116](https://github.com/Alimjan2013/tally-sdk/pull/116))

## 3.1.0

### Minor Changes

- AI apps get a code instead of a person's name, with a link to your page of them (`PERSON_PAGE`, `PAYMENT_PAGE`). ([#114](https://github.com/Alimjan2013/tally-sdk/pull/114))

## 3.0.0

### Major Changes

- Breaking: AI apps get rules only when asked; tally's own model no longer gets accounts, dates or people as examples. ([#112](https://github.com/Alimjan2013/tally-sdk/pull/112))
- Breaking: free-text habits are gone; an AI now remembers by making shop rules, the same ones tally files by. ([#112](https://github.com/Alimjan2013/tally-sdk/pull/112))

### Patch Changes

- A shop that glues an order number to its name ("Domainshop#4711") can have a rule. ([#112](https://github.com/Alimjan2013/tally-sdk/pull/112))

## 2.5.0

### Minor Changes

- `rules.moveWord` gives one word of a category rule another category. ([#110](https://github.com/Alimjan2013/tally-sdk/pull/110))

## 2.4.0

### Minor Changes

- Once you took a copy, a `copy_due` notice asks for the next one from the 1st of each month. ([#108](https://github.com/Alimjan2013/tally-sdk/pull/108))
- `GET /api/copy` is all of someone's tally as one zip, photos too; `restoreCopy` in `./node` opens it on any computer. ([#108](https://github.com/Alimjan2013/tally-sdk/pull/108))

## 2.3.0

### Minor Changes

- `rules.items` gives each rule's parts (`rule`, `words`, `into`), and `rules.setItem` can change a rule's `words`. ([#106](https://github.com/Alimjan2013/tally-sdk/pull/106))

## 2.2.0

### Minor Changes

- `people.joint()` leaves out mistakes and costs of only one of you, and adds up to the balance; new `other`, `cards`. ([#104](https://github.com/Alimjan2013/tally-sdk/pull/104))

### Patch Changes

- A top-up card of the joint account is one person's: a same-day transfer of yours no longer makes it yours. ([#104](https://github.com/Alimjan2013/tally-sdk/pull/104))

## 2.1.0

### Minor Changes

- `balances.saveLoans` and `summary.loans`: a loan's set payments, what is repaid, put by, and still to save each month. ([#102](https://github.com/Alimjan2013/tally-sdk/pull/102))

## 2.0.0

### Major Changes

- Breaking: what you owe each bank is a balance (`balances.owe`) in your net worth; the monthly card question is gone. ([#99](https://github.com/Alimjan2013/tally-sdk/pull/99))

### Patch Changes

- `POST /api/balances/owed` also takes what accounts without a balance hold, all in one save. ([#101](https://github.com/Alimjan2013/tally-sdk/pull/101))

## 1.3.2

### Patch Changes

- A receipt partly paid with points, a gift card or cash finds its payment: that part is a line of its own. ([#97](https://github.com/Alimjan2013/tally-sdk/pull/97))

## 1.3.1

### Patch Changes

- A China Merchants Bank account printed under two numbers counts once; lines already there twice step back. ([#95](https://github.com/Alimjan2013/tally-sdk/pull/95))

## 1.3.0

### Minor Changes

- Giving back money someone lent you is no longer spending: it takes off what you owe them. ([#93](https://github.com/Alimjan2013/tally-sdk/pull/93))
- A refund of a cost you split also takes off what the others owe you for it. ([#93](https://github.com/Alimjan2013/tally-sdk/pull/93))
- A refund (20 EUR up) with no payment to that shop on the same account is asked, and counts as nothing until then. ([#93](https://github.com/Alimjan2013/tally-sdk/pull/93))

### Patch Changes

- A joint payback whose line on your own bank comes over a week late no longer counts twice. ([#93](https://github.com/Alimjan2013/tally-sdk/pull/93))
- A transfer of yours is no longer paired with an equal top-up your partner made to the joint account. ([#93](https://github.com/Alimjan2013/tally-sdk/pull/93))

## 1.2.0

### Minor Changes

- A sync that changes a month's totals a lot is a notice, `total_jumped`, that names the payments behind it. ([#91](https://github.com/Alimjan2013/tally-sdk/pull/91))

## 1.1.0

### Minor Changes

- `places.list().returned`: money that came back is a mistake, a loan or a payback; answer with `places.returned`. ([#88](https://github.com/Alimjan2013/tally-sdk/pull/88))

### Patch Changes

- Money sent and back the same day, also through a joint account, counts as nothing: such months change. ([#88](https://github.com/Alimjan2013/tally-sdk/pull/88))
- A kind you gave your side of a joint payment stays when transfers are matched again. ([#88](https://github.com/Alimjan2013/tally-sdk/pull/88))

## 1.0.0

### Major Changes

- Breaking: backups are one file a ledger, at `/api/backups`; `/backup` and `/backups` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: share and upload links carry an id, so older ones stop opening unless `eventOfLink` answers for them. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `mirrorToNotion` takes a `Store`, and copies the one ledger you name. It runs at `POST /api/mirror`. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: the books are kept in SQLite, one database a person. `./postgres` and `openPostgres` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `RECEIPT_SENDERS`, `FORWARD_TO`, `MCP_LIMIT` and `AI_CALLS_PER_DAY_TOTAL` are options now, not settings. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: no `crons`: each ledger wakes itself for bank sync, checks and backups. The monthly report job is gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `./worker` and `createWorker` are gone: `./server` runs anywhere, through `./node` or `./cloudflare`. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `signIn` says which ledger an account opens. `userForLogin`, `addUser` and `linkLogin` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `API_TOKEN` opens only the ledger you name as `owner`; `/admin/users` and `/admin/logins` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))

### Minor Changes

- `./cloudflare`: each ledger is a Durable Object with its own database and alarm; files and backups go to R2. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- `./node`: `openFolder(path)` keeps the books in a folder, `openServer(path)` runs the whole server on it. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- `./testing`: the tests an adapter or a store of your own has to pass. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))

## 1.0.0-next.0

### Major Changes

- Breaking: backups are one file a ledger, at `/api/backups`; `/backup` and `/backups` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: share and upload links carry an id, so older ones stop opening unless `eventOfLink` answers for them. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `mirrorToNotion` takes a `Store`, and copies the one ledger you name. It runs at `POST /api/mirror`. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: the books are kept in SQLite, one database a person. `./postgres` and `openPostgres` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `RECEIPT_SENDERS`, `FORWARD_TO`, `MCP_LIMIT` and `AI_CALLS_PER_DAY_TOTAL` are options now, not settings. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: no `crons`: each ledger wakes itself for bank sync, checks and backups. The monthly report job is gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `./worker` and `createWorker` are gone: `./server` runs anywhere, through `./node` or `./cloudflare`. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `signIn` says which ledger an account opens. `userForLogin`, `addUser` and `linkLogin` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- Breaking: `API_TOKEN` opens only the ledger you name as `owner`; `/admin/users` and `/admin/logins` are gone. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))

### Minor Changes

- `./cloudflare`: each ledger is a Durable Object with its own database and alarm; files and backups go to R2. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- `./node`: `openFolder(path)` keeps the books in a folder, `openServer(path)` runs the whole server on it. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))
- `./testing`: the tests an adapter or a store of your own has to pass. ([#83](https://github.com/Alimjan2013/tally-sdk/pull/83))

## 0.31.0

### Minor Changes

- MCP: a change card can ask `proposal_state` whether its proposal was saved or undone elsewhere. ([#80](https://github.com/Alimjan2013/tally-sdk/pull/80))

## 0.30.0

### Minor Changes

- `MCP_LIMIT`: a limit on how often one user's AIs may call the MCP server. ([#78](https://github.com/Alimjan2013/tally-sdk/pull/78))
- MCP: tools that change something only propose; `save_change` saves a proposal by its id. `preview` is gone. ([#78](https://github.com/Alimjan2013/tally-sdk/pull/78))
- MCP answers give ids of eight characters instead of 36, and tools take either. ([#78](https://github.com/Alimjan2013/tally-sdk/pull/78))

## 0.29.0

### Minor Changes

- An AI gets a year of months, several shops or many new payments in one MCP call instead of one each. ([#76](https://github.com/Alimjan2013/tally-sdk/pull/76))
- The MCP `setup` tool leaves out the general rules unless asked, and names the accounts. ([#76](https://github.com/Alimjan2013/tally-sdk/pull/76))
- A saved receipt can be read by its id, also while it waits for its payment: receipts.get and GET /receipts/:receiptId. ([#75](https://github.com/Alimjan2013/tally-sdk/pull/75))

## 0.28.0

### Minor Changes

- An AI's change says which subscriptions, receipts and joint payments it answered, also when no money moves. ([#73](https://github.com/Alimjan2013/tally-sdk/pull/73))
- The MCP `to_do` tool gives the evidence behind each question, so an AI needs far fewer calls to answer. ([#73](https://github.com/Alimjan2013/tally-sdk/pull/73))

## 0.27.0

### Minor Changes

- Money back in an event keeps its own category; without one it comes off what the event's costs were filed under. ([#72](https://github.com/Alimjan2013/tally-sdk/pull/72))
- Breaking: groups are gone. A migration makes each one an event without dates; `trips` lists it. ([#72](https://github.com/Alimjan2013/tally-sdk/pull/72))

## 0.26.0

### Minor Changes

- Breaking: `rules.learn` is gone. `rules.offer(rowId)` says when to ask, `rules.decline(merchant)` keeps a no. ([#68](https://github.com/Alimjan2013/tally-sdk/pull/68))
- `rules.save` and `rules.delete` give a `batch` for `undo`, which brings the shop's old rule back. ([#68](https://github.com/Alimjan2013/tally-sdk/pull/68))

### Patch Changes

- Payments of an event no longer count towards a shop's rule. ([#68](https://github.com/Alimjan2013/tally-sdk/pull/68))

## 0.25.0

### Minor Changes

- Categories can be `fixed` costs: rent is totalled apart from subscriptions. ([#66](https://github.com/Alimjan2013/tally-sdk/pull/66))
- `recurring.setFor(rowId)` marks any payment as monthly, yearly or not repeating. ([#66](https://github.com/Alimjan2013/tally-sdk/pull/66))
- Asks once whether a monthly payment goes on under a new bank name. ([#66](https://github.com/Alimjan2013/tally-sdk/pull/66))

### Patch Changes

- One big purchase no longer hides a monthly plan, and a phone bill's few cents are no price change. ([#66](https://github.com/Alimjan2013/tally-sdk/pull/66))
- A rule you made for a shop goes before the category your word lists give it. ([#66](https://github.com/Alimjan2013/tally-sdk/pull/66))

## 0.24.0

### Minor Changes

- Bank sync knows which of your accounts a transfer went to; an unknown one is asked about once instead of guessed. ([#65](https://github.com/Alimjan2013/tally-sdk/pull/65))

### Patch Changes

- An own transfer waits 4 days for its other side before it is filed to savings, and a move you set yourself stays. ([#63](https://github.com/Alimjan2013/tally-sdk/pull/63))

## 0.23.0

### Minor Changes

- MCP: `createWorker({ mcpChangeView })` gives AI chats a card to save or undo a change (MCP Apps). ([#61](https://github.com/Alimjan2013/tally-sdk/pull/61))

## 0.22.0

### Minor Changes

- An AI can give its user a link to upload a bill: no sign-in, one import, 30 minutes, undone as one. ([#59](https://github.com/Alimjan2013/tally-sdk/pull/59))

## 0.21.0

### Minor Changes

- An AI connected over MCP can change your books, once you allow that app to. Every change can be undone as one. ([#57](https://github.com/Alimjan2013/tally-sdk/pull/57))
- A payment added by hand is no longer doubled when the bank's own line comes in later. ([#57](https://github.com/Alimjan2013/tally-sdk/pull/57))

## 0.20.0

### Minor Changes

- MCP: compared months add up, net worth over time and subscriptions can be asked, short codes stay hidden. ([#55](https://github.com/Alimjan2013/tally-sdk/pull/55))

## 0.19.1

### Patch Changes

- Money put straight from savings into someone else's pocket now lowers the savings balance. ([#53](https://github.com/Alimjan2013/tally-sdk/pull/53))

## 0.19.0

### Minor Changes

- Breaking: `kept` in a report is income − spending, whatever you saved or lent; `net` was the same and is gone. ([#51](https://github.com/Alimjan2013/tally-sdk/pull/51))
- Breaking: net worth is worked out from today's data for every day; `recordedFrom` is now `knownFrom`. ([#50](https://github.com/Alimjan2013/tally-sdk/pull/50))

## 0.18.0

### Minor Changes

- `tally.history()` tells what was changed on a payment, by whom, why, and what it was before. ([#48](https://github.com/Alimjan2013/tally-sdk/pull/48))
- An AI can read your tally over MCP: compare months, find payments, explain balances. Off until you set `MCP_URL`. ([#48](https://github.com/Alimjan2013/tally-sdk/pull/48))

## 0.17.0

### Minor Changes

- Breaking: `places.even` counts what is left as spent or earned, in the `category` you give it. ([#46](https://github.com/Alimjan2013/tally-sdk/pull/46))

### Patch Changes

- What you write off of a debt comes off that person's balance in `places` once, not twice. ([#46](https://github.com/Alimjan2013/tally-sdk/pull/46))

## 0.16.0

### Minor Changes

- A card's own bill is optional: a repayment above the purchases tally knows is one question in `places.list()`. ([#44](https://github.com/Alimjan2013/tally-sdk/pull/44))

## 0.15.0

### Minor Changes

- Reports and lists count what you say about money with a person; `places.months()` is gone, use `report()`. ([#42](https://github.com/Alimjan2013/tally-sdk/pull/42))

## 0.14.0

### Minor Changes

- `tally.places.even(personId)` closes the little that is left between you and someone. ([#40](https://github.com/Alimjan2013/tally-sdk/pull/40))

## 0.13.0

### Minor Changes

- Breaking: renaming a person to a name only the bank gives throws; merge the two first. ([#38](https://github.com/Alimjan2013/tally-sdk/pull/38))

### Patch Changes

- A renamed person keeps the payments where the bank prints their old name. ([#38](https://github.com/Alimjan2013/tally-sdk/pull/38))

## 0.12.2

### Patch Changes

- A person can go by the name of someone merged into them; splitting the two gives the old name back. ([#36](https://github.com/Alimjan2013/tally-sdk/pull/36))

## 0.12.1

### Patch Changes

- Money with others: a shared cost names who has the rest, or nobody once the joint account paid it back. ([#34](https://github.com/Alimjan2013/tally-sdk/pull/34))

## 0.12.0

### Minor Changes

- Reading a receipt also returns the saved ones that look the same, so an app can warn before it is saved twice. ([#32](https://github.com/Alimjan2013/tally-sdk/pull/32))

## 0.11.0

### Minor Changes

- A receipt put on an open payment files it at once, by what was bought; undoing the receipt undoes that too. ([#30](https://github.com/Alimjan2013/tally-sdk/pull/30))

### Patch Changes

- After merging two people, new payments are filed again; every step failed to save on Postgres. ([#29](https://github.com/Alimjan2013/tally-sdk/pull/29))
- A sign-in lasts as long as you use the app; it ended after 7 days even with daily use. ([#29](https://github.com/Alimjan2013/tally-sdk/pull/29))

## 0.10.0

### Minor Changes

- Breaking: `Report.recurring` is gone; use `tally.recurring.list()`. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Breaking: `confirmedMonthly`, `TripSummary.myShare` and `JointSplit.partnerId` are gone. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Breaking: a monthly report's `apart` is `{ label, categories }`; its sum is `totals.apart`. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Breaking: a `Source` no longer has `capabilities` or `specificationVersion`. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Breaking: `GET /alerts`, `GET /reports`, `POST /reports/:month` and the bank transactions preview are gone. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- A monthly report lists where you went most often (`visited`). ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- The Inbox's suggestion says where the money went (`to`), not only its kind and category. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))

### Patch Changes

- Revolut: amounts of a thousand and more are read, and 0.00 card checks are left out. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Wise: euros exchanged from another currency are kept, as an exchange. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- S-Pankki: `1.250,00` is read right, and a total line no longer stops the file. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Bank sync reads every page of payments, or fails, instead of leaving some out. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Dates that don't exist, like 31 February, are refused with a clear message. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- A payment due on the 31st stays on the 31st after a shorter month. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Names in Cyrillic, Greek and other scripts are recognised in payments. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- A payment in the receipt's currency with another amount is no longer called an exact match. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Renaming a category also renames what money with a person was for. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Backups include your net worth of past days. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- The Notion copy no longer undoes a change made while it runs, or rewrites the same pages every week. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Someone named in a deleted shared cost can no longer be removed by accident; mark them as left. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- A receipt scan that fails on a share link says so, with the scans left. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))
- Splitting by 3 or 6 is exact, not off by a cent on large amounts. ([#26](https://github.com/Alimjan2013/tally-sdk/pull/26))

## 0.9.0

### Minor Changes

- Breaking: whoIsCalling throws AuthUnavailable (503) when Neon Auth can't answer, instead of saying nobody is signed in. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))

### Patch Changes

- Connecting a bank again replaces the connection whose consent ended, and an unlinked bank is no longer listed. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- Balance checks and net worth count money moved into an account in another currency, as the balance page does. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- Answering a joint payment again takes back the loan the earlier answer made. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- A payment the decisions model calls no purchase isn't sent to the chat model too, nor asked about again. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- tell({ rules }) keeps the rules and answers of an account that a wallet's bill brought. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- PUT /transactions/:id/split accepts myWeight 0: the others owe all of it. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- A receipt with an impossible due date no longer stops the list of waiting receipts. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- Taking a bank row off a shared cost or payment brings back the amount that was written down. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))
- Bank sync saves no balance for an account while one of the bank accounts it adds up can't be read. ([#25](https://github.com/Alimjan2013/tally-sdk/pull/25))

## 0.8.1

### Patch Changes

- Removed code nothing used, and the Worker's test endpoint `POST /api/engine/decisions-check`. ([#21](https://github.com/Alimjan2013/tally-sdk/pull/21))

- `memoryStore`: payments saved together keep their order.

## 0.8.0

### Minor Changes

- Breaking: `receipts.link` returns `{ row, batch }`. Pass `batch` to `decisions.undo` to take the link back. ([#19](https://github.com/Alimjan2013/tally-sdk/pull/19))

### Patch Changes

- Bank sync: a closing balance dated yesterday is saved as it is, without taking off today's payments. ([#19](https://github.com/Alimjan2013/tally-sdk/pull/19))
- Import: the same amount in another currency is no longer skipped as a duplicate. ([#19](https://github.com/Alimjan2013/tally-sdk/pull/19))
- Shared events: only what the owner wrote down links to their bank rows by itself. Adds database migration 0011. ([#19](https://github.com/Alimjan2013/tally-sdk/pull/19))
- Subscriptions: one whose bank text gained a word keeps its charges. Monthly totals can go up. ([#19](https://github.com/Alimjan2013/tally-sdk/pull/19))

## 0.7.1

### Patch Changes

- Answers saved by an older release are built again after an upgrade. ([#17](https://github.com/Alimjan2013/tally-sdk/pull/17))

## 0.7.0

### Minor Changes

- One list of people: everyone the bank names is in it, and two names can be merged into one person. ([#15](https://github.com/Alimjan2013/tally-sdk/pull/15))

## 0.6.0

### Minor Changes

- Choose your AI provider: `AI_API_KEY`, `AI_BASE_URL` and `AI_MODEL` (was `OPENAI_MODEL`). ([#13](https://github.com/Alimjan2013/tally-sdk/pull/13))

## 0.5.0

### Minor Changes

- `places`: who has money of yours, one question a month for each person, answers you can undo. ([#10](https://github.com/Alimjan2013/tally-sdk/pull/10))

## 0.4.0

### Minor Changes

- Names, phone numbers, addresses, emails and long numbers are masked in text sent to AI models, then put back. ([#9](https://github.com/Alimjan2013/tally-sdk/pull/9))

## 0.3.0

### Minor Changes

- The model is also told what was bought (`item`), so that goes to the AI model too. ([#6](https://github.com/Alimjan2013/tally-sdk/pull/6))
- `recurring.summary()` items have `charge`, your part of one payment; `monthly` spreads a yearly one. ([#7](https://github.com/Alimjan2013/tally-sdk/pull/7))
- Money that came back whole is a move by itself. ([#6](https://github.com/Alimjan2013/tally-sdk/pull/6))
- Payments that come once a year are found too: `every` says "month" or "year". ([#7](https://github.com/Alimjan2013/tally-sdk/pull/7))

## 0.2.0

### Minor Changes

- Breaking: bad dates, amounts and ids now throw instead of being saved or lost. ([#2](https://github.com/Alimjan2013/tally-sdk/pull/2))
- `receipts.save` needs only a date and items. ([#2](https://github.com/Alimjan2013/tally-sdk/pull/2))
- Subscriptions stay listed when their price changes, and `recurring.summary()` gives their cost. ([#2](https://github.com/Alimjan2013/tally-sdk/pull/2))
- `trips.split` returns `before`, so you can undo it. ([#2](https://github.com/Alimjan2013/tally-sdk/pull/2))

## 0.1.0

### Minor Changes

- The first release.
