import { parseCsv } from "../csv";
import type { Account, RawRow } from "../types";

const num = (s: string) => (s.trim() ? Number(s.replace(/,/g, "")) : NaN);

/**
 * Revolut account statement CSV:
 * Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance
 * Only COMPLETED rows are kept; pending rows come back in the next export.
 */
export function parseRevolut(text: string, account: Account = "Revolut"): RawRow[] {
  const out: RawRow[] = [];
  for (const r of parseCsv(text)) {
    if (r["State"] !== "COMPLETED") continue;
    const rawAmount = num(r["Amount"]);
    let fee = num(r["Fee"] || "0");
    if (!Number.isFinite(rawAmount) || (rawAmount === 0 && !(fee > 0))) continue; // 0.00: the shop only checked the card
    // Plan fees come as Amount 0 with the charge in Fee: count the fee as the amount.
    let amount = rawAmount;
    if (rawAmount === 0 && fee > 0) {
      amount = -fee;
      fee = 0;
    }
    const started = r["Started Date"];
    const date = (r["Completed Date"] || started).slice(0, 10);
    const currency = r["Currency"] || "EUR";
    out.push({
      importId: ["revolut", account, r["Product"], started, rawAmount.toFixed(2), r["Description"]].join("|"),
      account,
      date,
      name: r["Description"],
      amount,
      currency,
      fee,
      bankType: r["Type"],
      notes: r["Product"] && r["Product"] !== "Current" ? `Revolut ${r["Product"]}` : undefined,
    });
  }
  return out;
}

/** A statement row of another product than the main account (a pocket, a fund), by the note above. */
export const isOtherRevolutProduct = (bankNotes: string) => /^Revolut (?!Current)/.test(bankNotes);
