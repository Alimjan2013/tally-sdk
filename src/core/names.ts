/** Matching the names a bank prints against the names you told tally. */
const tokens = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\p{Script=Han}+/gu, " $& ").split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

const HAN = /\p{Script=Han}/u;
/**
 * A name in Chinese is one run of characters with no words in it. It has to be the whole run ("李明", not "李明餐饮"),
 * or stand right after a word for from or to. The dots inside a name are written in several ways.
 */
function hanHit(text: string, alias: string): boolean {
  const plain = (s: string) => s.normalize("NFKC").replace(/(?<=\p{Script=Han})\s*[·•・‧.]\s*(?=\p{Script=Han})/gu, "");
  const want = plain(alias).trim();
  return want.length > 1 && plain(text).split(/[^\p{Script=Han}a-z0-9]+/iu).some((run) => run === want || (run.endsWith(want) && /(来自|给|向|到)$/.test(run.slice(0, -want.length))));
}

/** True when every word of the alias is in the bank text, in any order ("VIRTANEN MAIJA" matches "Transfer from MAIJA VIRTANEN"). */
export function aliasHit(text: string, alias: string): boolean {
  if (HAN.test(alias)) return hanHit(text, alias);
  const want = tokens(alias);
  if (!want.length || want.join("").length < 3) return false;
  const have = new Set(tokens(text));
  return want.every((w) => have.has(w));
}

/** True when the bank text names this person (any of their aliases). */
export const personIn = (text: string, p: { aliases: Iterable<string> }) => [...p.aliases].some((a) => aliasHit(text, a));

/** Who a row's bank text names, or else the bank's note beside it (a payment app puts its own name in the text). */
export function namedOn<P extends { aliases: Iterable<string> }>(text: string, note: string, people: P[]): P[] {
  const inText = people.filter((p) => personIn(text, p));
  return inText.length ? inText : people.filter((p) => personIn(note, p));
}

/** Who a payment went to, where the bank's text names both sides ("Payer: A | Payee: B", "A -> B | ..."); else the whole text. */
export const paidTo = (text: string) => (/\bPayee:([^|]*)/i.exec(text) ?? / -> ([^|]*)/.exec(text))?.[1]?.trim() || text;
