import { parseCsv } from "../csv";
import type { RawRow } from "../types";

/** Accepts 2026-11-14, 14.11.2026 or 14/11/2026. */
function isoDate(s: string): string {
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const [d, m, y] = s.split(/[./]/);
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/** "-1 400,00 €" or "-1400.00" -> -1400 */
export function parseAmount(s: string): number {
  const clean = s.replace(/[€\s  ]/g, "").replace(/[−–]/g, "-");
  return Number(clean.includes(",") && !clean.includes(".") ? clean.replace(",", ".") : clean.replace(/,/g, ""));
}

/**
 * S-Pankki rows as a simple CSV: date, description, amount (EUR).
 * This is what the screenshot OCR step produces; column names are matched loosely
 * so a real S-Pankki export with similar columns also works.
 */
export function parseSPankki(text: string): RawRow[] {
  const out: RawRow[] = [];
  const seen = new Map<string, number>();
  for (const r of parseCsv(text)) {
    const key = (re: RegExp) => Object.keys(r).find((k) => re.test(k));
    const dateK = key(/^(date|päivämäärä|kirjauspäivä|pvm)/i);
    const descK = key(/^(description|saaja|maksaja|receiver|selite|name)/i);
    const amtK = key(/^(amount|summa|määrä)/i);
    if (!dateK || !descK || !amtK || !r[dateK]) continue;
    const date = isoDate(r[dateK]);
    const amount = parseAmount(r[amtK]);
    if (!Number.isFinite(amount)) continue;
    const name = r[descK];
    // Same payee, same day, same amount can legitimately happen twice: number them.
    const baseId = ["spankki", date, amount.toFixed(2), name].join("|");
    const n = (seen.get(baseId) ?? 0) + 1;
    seen.set(baseId, n);
    out.push({
      importId: n > 1 ? `${baseId}|${n}` : baseId,
      account: "S-Pankki",
      date,
      name,
      amount,
      currency: "EUR",
      amountEur: amount,
      fee: 0,
      bankType: amount > 0 ? "IN" : "OUT",
    });
  }
  return out;
}
