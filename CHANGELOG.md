# @is-ali/tally-sdk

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
