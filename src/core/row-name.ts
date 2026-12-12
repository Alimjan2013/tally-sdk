/** Naming a bank row from its receipt. Kept apart from receipts.ts so the web app can use it too. */

const GENERIC = /^(groceries|grocery shopping|shopping|purchase|payment|receipt|food|lunch|dinner|coffee)\.?$/i;

/**
 * A clearer name for the bank row, from what the document says: the company and what it was for
 * ("Norwegian – Flights Helsinki–Lisbon, 15–24 Dec"). Shop receipts (groceries) return "": the
 * bank's shop name already says it, and the items are on the row.
 */
export function rowNameFor(r: { store?: string; summary?: string; kind?: string }): string {
  const store = (r.store ?? "").trim();
  // Card numbers are in Notes already; a name doesn't need them.
  const summary = (r.summary ?? "")
    .replace(/,?\s*(?:paid with\s+)?(?:visa|mastercard|amex|debit card|credit card|card)\s*\*+\s*\d{4}/gi, "")
    .trim()
    .replace(/[.,;]$/, "");
  if (!summary || GENERIC.test(summary) || r.kind === "receipt") return "";
  // "Norwegian Air Shuttle AOC AS" is already named by "Norwegian round-trip flights…".
  const brand = store.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!store || summary.toLowerCase().includes(store.toLowerCase()) || (brand.length > 2 && summary.toLowerCase().includes(brand))) return summary.slice(0, 160);
  return `${store} – ${summary}`.slice(0, 160);
}
