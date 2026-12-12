import { parseCsv } from "../csv";
import type { RawRow } from "../types";

/** "22-11-2026" -> "2026-11-22" */
const isoDate = (d: string) => d.split("-").reverse().join("-");
const num = (s: string | undefined) => (s ? Number(s.replace(/,/g, "")) : 0);

/**
 * Wise balance statement CSV (one file per currency).
 *
 * Lines in another currency (money sent on from the CNY balance) come in with no EUR amount: the value step
 * gives them one from the conversions into that currency (core/fx.ts), the same way as for the bank sync.
 * The conversion itself is a Move to the same account, an exchange (ignored in totals) and its fee becomes its own row.
 */
export function parseWise(text: string): RawRow[] {
  const rows = parseCsv(text);
  const out: RawRow[] = [];

  for (const r of rows) {
    const amount = num(r["Amount"]);
    const currency = r["Currency"];
    const fee = num(r["Total fees"]);
    const date = isoDate(r["Date"]);
    const detail = r["Transaction Details Type"];
    const name = r["Merchant"] || r["Description"];
    const base = {
      account: "Wise" as const,
      date,
      currency,
      fee,
      bankType: detail || r["Transaction Type"],
    };
    const id = ["wise", currency, r["TransferWise ID"], r["Transaction Type"]].join("|");

    // The receiving side of a conversion (CREDIT CONVERSION in the target currency) is
    // pure bookkeeping: the EUR side already records it.
    if (detail === "CONVERSION" && amount > 0) continue;

    const amountEur = currency === "EUR" ? amount : null;

    out.push({ ...base, importId: id, name, amount, amountEur, notes: r["Payment Reference"] || undefined });

    if (detail === "CONVERSION" && fee > 0)
      out.push({
        ...base,
        importId: `${id}|fee`,
        name: "Wise conversion fee",
        amount: -fee,
        amountEur: currency === "EUR" ? -fee : null,
        fee: 0,
        bankType: "FEE",
      });
  }
  return out;
}
