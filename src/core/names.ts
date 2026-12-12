/** Matching the names a bank prints against the names you told tally. */
const tokens = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").split(/[^a-z0-9]+/).filter(Boolean);

/** True when every word of the alias is in the bank text, in any order ("VIRTANEN MAIJA" matches "Transfer from MAIJA VIRTANEN"). */
export function aliasHit(text: string, alias: string): boolean {
  const want = tokens(alias);
  if (!want.length || want.join("").length < 3) return false;
  const have = new Set(tokens(text));
  return want.every((w) => have.has(w));
}
