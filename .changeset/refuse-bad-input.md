---
"@is-ali/tally-sdk": minor
---

A subscription stays in `recurring.list()` when its price changes, and `recurring.summary()` says what they all cost you. `trips`, `groups`, `people`, `debts.add`, `debts.split`, `receipts.save` and `recurring.set` refuse input that was stored or lost silently before: a date that doesn't exist, an amount that isn't a number, a payment or person that isn't there. `trips.split` returns `before`, so it can be undone, and `receipts.save` needs only a date and items.
