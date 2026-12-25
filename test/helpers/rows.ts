/** Made-up payments, for tests: a row as tally shows it, and a line as an import hands it over. */
import type { Txn } from "../../src/core/report";
import type { LedgerRow } from "../../src/core/types";

export const txn = (id: string, date: string, amountHome: number, name = `Shop ${id}`, extra: Partial<Txn> = {}): Txn => ({
  id, date, name, account: "Everyday", amountHome, kind: "Spend", category: null, share: 1, needsReview: false, notes: "", matched: false, ...extra,
});

export const line = (importId: string, date: string, amount: number, extra: Partial<LedgerRow> = {}): LedgerRow => ({
  importId, account: "Everyday", date, name: `Shop ${importId}`, amount, currency: "EUR", amountHome: amount, fee: 0,
  bankType: "Card Payment", kind: "Spend", category: "Groceries", share: 1, needsReview: false, ...extra,
});
