---
"@is-ali/tally-sdk": minor
---

A subscription stays in `recurring.list()` when its price changes, and new `recurring.summary()` says what they all cost a month and a year. A tracked one with a new price can show up as a price change; month totals stay the same.

Breaking: `trips`, `groups`, `people`, `debts.add`, `debts.split`, `receipts.save` and `recurring.set` throw on input that was stored or lost silently before, such as a date that doesn't exist, an amount that isn't a number, or a payment or person that isn't there. Catch the error and show it.

`trips.split` returns `before`, so it can be undone, and `receipts.save` needs only a date and items.
