/**
 * Keeps personal details out of what a model reads: each is swapped for a placeholder ("<PERSON_1>") on the way out
 * and put back in the answer. core/ai.ts does this for every request, so nothing else has to remember it.
 *
 * Swapped: the people you know (names and how banks print them), emails, phone numbers, account, card, order and
 * booking numbers, and addresses. Shops, items, amounts, dates and a card's last four digits stay: the answer needs them.
 *
 * Only text, and only what can be told by a list or its shape: someone tally doesn't know, or an address written in an
 * unusual way, can get through. Photos and PDFs are sent as they are.
 */
import type { Person } from "./people";
import { UUID } from "./util";

type Kind = "PERSON" | "EMAIL" | "PHONE" | "NUMBER" | "ADDRESS";

const PLACEHOLDER = /<?\b(PERSON|EMAIL|PHONE|NUMBER|ADDRESS)_(\d+)\b>?/g;

/** For the model, when something was swapped. */
export const MASK_NOTE = "Text like <PERSON_1> or <NUMBER_2> stands for a personal detail that was left out. Where your answer needs that detail, copy the placeholder exactly.";

const EMAIL = /[\p{L}\d._%+-]{1,64}@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/gu;

const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){2,7}(?: ?[A-Z\d]{1,3})?\b/g;
const CARD = /(?<!\d)\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}(?!\d)/g;
/** A national id with a letter in it (Finland: 010190-123A). */
const ID_NUMBER = /(?<!\d)\d{6}[-+A]\d{3}[\dA-Z](?![\dA-Z])/g;
const PHONES = [
  /(?<![\d.,])(?:\+|00)[1-9]\d{0,2}(?:[ -]?\(?\d{1,4}\)?){2,6}(?![\d]|[.,]\d)/g,
  /(?<![\d.,-]|\d )0\d{1,3}[ -]\d{3,4}[ -]?\d{2,4}(?:[ -]\d{2,4})?(?![\d]|[.,]\d)/g,
  /(?<![\d.,-])\(?[2-9]\d{2}\)?[ -]\d{3}-\d{4}(?!\d)/g,
  /(?<![\d.,-])1[3-9]\d([ -])\d{4}\1\d{4}(?!\d)/g,
];
/** "305-1234567-1234567": an order number in parts. */
const PARTS = /(?<![\p{L}\d-])\d{2,}(?:-\d{2,})+(?![\p{L}\d-])/gu;
const LONG = /\d{7,}[Xx]?/g;
const LABELLED =
  /((?:order|booking|reservation|confirmation|pnr|reference|ref|invoice|customer|member(?:ship)?|account|tracking|ticket|passport|tilaus|varaus|viite|asiakas|lasku|bestellung|buchung|rechnung|kunden|commande|pedido|订单|单号|编号|会员|卡号|账号|护照)[\p{L}]*\.?(?:[ -]?(?:reference|ref|no|nr|number|numero|id|code|号码|号)){0,2}\.?)(\s*[:：#]\s*#?|\s+#?)(\d[\d ]{4,}\d|(?=[a-z-]*\d)[a-z\d][a-z\d-]{4,}|(?<=[:：#]\s*|\s)[a-z]{5,8})(?![\p{L}\d])/giu;

const ADDRESS_LINE = /((?:address|ship(?:ping)? to|deliver(?:y)? to|osoite|adresse|adress|dirección|indirizzo|地址)[ \t]*[:：][ \t]*)(\S[^\n;|]{2,80}?)(?=\s*(?:[\n;|]|\s{2}|$)|\s+\S?\d+[.,]\d{2}\b)/giu;
/** The same, with the name and address on the lines under it: up to four, ending at an empty line, a label or a price. */
const ADDRESS_BLOCK = /((?:address|ship(?:ping)? to|deliver(?:y)? to|osoite|adresse|adress|dirección|indirizzo|地址)[ \t]*[:：]?[ \t]*\n)((?:(?![^\n]*(?:[:：]|\d[.,]\d{2}))[^\n]*\S[^\n]*(?:\n|$)){1,4})/giu;
const PERSON_LINE = /((?:recipient|receiver|cardholder|passenger|guest name|customer name|full name|vastaanottaja|empfänger|destinataire|收货人|收件人|联系人|姓名|乘客)\s*[:：]\s*)(\p{L}[\p{L} .'’-]{0,40}[\p{L}.])/giu;
/** Whom a Chinese payment app names in its own words: "发给Liisa (li)", "来自LIISA ESIMERKKI". A bank or a shop is written in Chinese there. */
const SENT = /((?:发给|转给)\s*)(?![你我])([^\s·|，。,;；:：()（）]{1,20}(?:\s?[(（][^)）\n]{1,20}[)）])?)|(来自\s*)([A-Za-z][A-Za-z .'-]{1,40}[A-Za-z])/gu;
const GREETING = /(?<!\p{L})((?:Hi|Hello|Dear|Hei|Moi|Hej|Hallo|Bonjour|Hola)\s+)(?!Customer|Guest|there)(\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+){0,2})(?=\s*[,!:\n])/gu;
const STREETS = [
  // Mannerheimintie 12 B 34, Hauptstraße 5, Esimerkkiaukio 1, 00100 Helsinki
  /(?<!\p{L})\p{L}[\p{L}-]{2,}(?:katu|tie|kuja|polku|väylä|kaari|gatan|vägen|straße|strasse|gasse|straat|laan|aukio|tori|ranta|rinne|penger|platz|plein|torg|torget)\s+\d+(?:\s?[a-z](?!\p{L}))?(?:\s\d{1,3}(?![\d.,]))?(?:,?\s+\d{5}\s+\p{L}+)?/giu,
  // 12 Baker Street
  /(?<![\d.,])\d{1,5}[a-z]?,?\s+(?:\p{Lu}[\p{L}'’.]+\s+){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Boulevard|Blvd|STREET|ROAD|AVENUE)(?!\p{L})/gu,
  // Calle Mayor 5, 12 rue de Rivoli
  /(?<!\p{L})(?:Calle|Avenida|Rua|Via|Rue|Carrer)\s+(?:\p{L}[\p{L}'’.-]*\s+){1,4}\d{1,4}(?![\d.,])/gu,
  /(?<!\d)\d{1,4},?\s+(?:rue|avenue|boulevard)\s+(?:d[eu]s?\s+(?:la\s+)?|d['’])?\p{Lu}[\p{L}'’-]+/gu,
  // 示例市样例区幸福路12号3单元501室, and 3栋2单元501; "南京路12号店" is a shop
  /(?:\p{Script=Han}{2,8}(?:省|自治区))?(?:(?:(?![市区县镇])\p{Script=Han}){1,8}[市区县镇]){0,4}(?:(?![市区县镇])\p{Script=Han}){1,6}?[路街道巷弄]\s?\d+\s?号(?!店)(?:[\d\p{Script=Han}-]{0,14}(?:室|单元\d+))?/gu,
  /\d{1,4}(?:栋|幢|号楼)(?:\d{1,3}单元)?\d{0,5}室?/g,
];

/** An id of ours, or a person's code. */
const KEPT = /([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|\bPerson-[B-DF-HJ-NP-TV-XZ]{6}(?![a-z]))/i;

const digits = (s: string) => s.replace(/\D/g, "").length;
/** 2026-11-02, 02-11-2026, 20261102 (and a time run on to it): a day the answer needs. */
const isDate = (s: string) => /^(?:20\d\d[ -]?(?:0[1-9]|1[0-2])[ -]?(?:[0-2]\d|3[01])(?:\d{4}|\d{6})?|(?:[0-2]\d|3[01])[ -](?:0[1-9]|1[0-2])[ -]20\d\d)$/.test(s);
/** Currencies whose everyday sums run to seven digits, and the common ones. */
const CURRENCY = "EUR|USD|GBP|CNY|RMB|JPY|KRW|VND|IDR|HUF|CLP|COP|ISK|SEK|NOK|DKK|CHF|INR|TRY|THB|PLN|CZK";
const MONEY_AFTER = new RegExp(`^(?:[.,]\\d{1,2}(?!\\d)|\\s?(?:[€$£¥₩₫元]|(?:${CURRENCY})(?!\\p{L})))`, "iu");
const MONEY_BEFORE = new RegExp(`(?:[€$£¥₩₫]\\s?|\\d\\.|(?<!\\p{L})(?:${CURRENCY})\\s?|(?:amount|total|sum|price|yhteensä|summa|金额|合计|总计|实付)[^\\d\\n]{0,12})-?$`, "iu");
/** "1500000.00", "1500000 KRW", "Total: 1500000": money, however long. */
const isAmount = (text: string, at: number, length: number) =>
  MONEY_AFTER.test(text.slice(at + length, at + length + 8)) || MONEY_BEFORE.test(text.slice(Math.max(0, at - 30), at));

/** Every way a person may be named: the whole name, how banks print it, and each part of it ("Hi Matti"). */
export function namesOf(people: Pick<Person, "name" | "aliases" | "relation">[]): string[] {
  const words = (s: string) => s.split(/[^\p{L}'’-]+/u).filter((w) => w.length > 2);
  // "Other" is often a company (a landlord): only its whole name, so a word in it doesn't hide a shop.
  return people.flatMap((p) => [p.name, ...p.aliases].flatMap((n) => [n, ...(p.relation === "other" ? [] : words(n))]));
}

/** What people are called when they have no name yet: hiding these hides nothing. */
const NOT_NAMES = new Set(["person", "email", "phone", "number", "address", "me", "you", "partner", "friend", "family", "other", "the", "and", "from", "payment", "transfer"]);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const plain = (n: string) => n.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC");
/** A letter with or without its marks, and "ae" for "ä": banks print MAKINEN, MAEKINEN and Mäkinen for one person. */
const LETTER: Record<string, string> = { a: "[aàáâãäåā]", c: "[cçćč]", e: "[eèéêëēę]", i: "[iìíîïı]", n: "[nñń]", o: "[oòóôõöøō]", s: "[sśšş]", u: "[uùúûüūů]", y: "[yýÿ]", z: "[zźżž]" };
const anyMarks = (n: string) => n.replace(/ä|ö|ü|[aou]e|./gu, (x) => (x.length > 1 || /[äöü]/.test(x) ? `${LETTER[plain(x)[0]!]}e?` : (LETTER[plain(x)] ?? escape(x))));

/** The names as one pattern, longest first; Chinese has no spaces between words, so there a name is found anywhere. */
function nameRule(names: string[]): RegExp | null {
  const list = [...new Set(names.map((n) => n.normalize("NFC").trim().toLowerCase()))].filter((n) => n.length > 1 && /\p{L}/u.test(n) && !NOT_NAMES.has(n)).sort((a, b) => b.length - a.length);
  if (!list.length) return null;
  const one = (n: string) => {
    const s = n.split(/\s+/).map(anyMarks).join("\\s+");
    return /\p{Script=Han}/u.test(n) ? s : `(?<![\\p{L}\\d])${s}(?![\\p{L}\\d])`;
  };
  return new RegExp(list.map(one).join("|"), "giu");
}

/** A masker for one request: the same detail gets the same placeholder in all of it, and `restore` knows them all. */
export function masker(names: string[]) {
  const originals = new Map<string, string>();
  const given = new Map<string, string>();
  const people = nameRule(names);

  const back = (s: string): string => s.replace(PLACEHOLDER, (all, kind: string, n: string) => originals.get(`${kind}_${n}`) ?? all);
  const swap = (kind: Kind, value: string) => {
    // An address can hold a name that was swapped before it.
    const original = back(value);
    const known = given.get(`${kind} ${original}`);
    if (known) return known;
    const id = `${kind}_${[...originals.keys()].filter((k) => k.startsWith(kind)).length + 1}`;
    originals.set(id, original);
    given.set(`${kind} ${original}`, `<${id}>`);
    return `<${id}>`;
  };
  const number = (s: string, at: number, text: string) => (isDate(s) || isAmount(text, at, s.length) ? s : swap("NUMBER", s));
  const label = (kind: Kind) => (_: string, before: string, value: string) => before + swap(kind, value);

  function text(s: string): string {
    if (UUID.test(s)) return s;
    s = s.replace(EMAIL, (m) => swap("EMAIL", m));
    s = s.replace(ADDRESS_BLOCK, (_, before: string, lines: string) => before + lines.replace(/\S[^\n]*/g, (l) => swap("ADDRESS", l)));
    s = s.replace(ADDRESS_LINE, label("ADDRESS")).replace(PERSON_LINE, label("PERSON")).replace(GREETING, label("PERSON"));
    s = s.replace(SENT, (_, to: string | undefined, whom: string, from: string, who: string) => (to ? to + swap("PERSON", whom) : from + swap("PERSON", who)));
    for (const street of STREETS) s = s.replace(street, (m) => swap("ADDRESS", m));
    if (people) s = s.replace(people, (m) => swap("PERSON", m));
    s = s.replace(IBAN, (m) => (digits(m) >= 8 ? swap("NUMBER", m) : m));
    s = s.replace(CARD, (m) => swap("NUMBER", m)).replace(ID_NUMBER, (m) => swap("NUMBER", m));
    s = s.replace(LABELLED, (m, name: string, gap: string, value: string) => {
      // A code without a digit only where a booking's code belongs: "Booking reference: ABCDEF".
      // Or after the word itself: "Hotel Example, ref ABCDEF". Not in a text all in capitals, where any word looks like a code.
      const letters = /^[A-Z]{5,8}$/.test(value) && (/[:：#]/.test(gap) ? /booking|reservation|confirmation|pnr|varaus/i.test(name) : /pnr$/i.test(name) || (/ref(?:erence)?\.?$/i.test(name) && /[a-z]/.test(name)));
      const code = /\d/.test(value) || letters;
      return code && !isDate(value) ? name + gap + swap("NUMBER", value) : m;
    });
    for (const phone of PHONES) s = s.replace(phone, (m) => (digits(m) >= 8 && digits(m) <= 15 && !isDate(m) ? swap("PHONE", m) : m));
    s = s.replace(PARTS, (m) => (digits(m) >= 9 && !isDate(m) ? swap("NUMBER", m) : m));
    return s.replace(LONG, number);
  }

  /** `f` on every string in a value, and `key` on its keys. */
  const each = (v: unknown, f: (s: string) => string, key = (k: string) => k): unknown =>
    typeof v === "string" ? f(v) : Array.isArray(v) ? v.map((x) => each(x, f, key)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [key(k), each(x, f, key)])) : v;

  return {
    mask: <T>(v: T): T => each(v, text) as T,
    /** Keys too: an answer can be keyed by one of the choices the model was given. */
    restore: <T>(v: T): T => each(v, back, back) as T,
    /** Whether anything was swapped, so the model has to be told about placeholders. */
    used: () => originals.size > 0,
  };
}

/** What an AI connected over MCP calls someone: the same every time, and it says nothing about them. Letters only, so nothing takes it for a number. */
export function personCode(id: string): string {
  const LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
  let n = parseInt(id.replace(/-/g, "").slice(0, 12), 16);
  let code = "";
  for (let i = 0; i < 6; i++, n = Math.floor(n / LETTERS.length)) code += LETTERS[n % LETTERS.length];
  return `Person-${code}`;
}
export const PERSON_CODE = /\bPerson-[B-DF-HJ-NP-TV-XZ]{6}(?![a-z])/gi;

/** What stands where the user's own name was, and where a name is that could be several people or nobody tally knows. */
const HAN = /\p{Script=Han}/u;

const YOU = "[the user]";
const SOMEONE = "[person]";

const ONE = "(Person-[A-Z]{6}|\\[the user\\])";
/** "Liisa Anna Esimerkki" where only the first and the last name are known, and what is left of "Liisa E.". */
const AGAIN = new RegExp(`${ONE}(?: (?:\\p{Lu}[\\p{L}'’-]* ){0,2}\\1)+`, "gu");
const INITIAL = new RegExp(`${ONE} \\p{Lu}\\.?(?![\\p{L}\\d.'’-])`, "gu");

export interface Codes {
  names: string[];
  codeOf: (name: string) => string;
}

/**
 * The code for every way each of these people may be named. `words`: what the user calls their accounts and categories;
 * a part of a name only the bank gives ("Travel") doesn't hide those. `isName`: whether a bank's name for someone is a
 * person's; of any other ("Clean App") the parts are just words.
 */
export function codesFor(people: Pick<Person, "id" | "name" | "aliases" | "relation" | "also">[], words: string[] = [], isName: (name: string) => boolean = () => true): Codes {
  const key = (s: string) => plain(s).replace(/\s+/g, " ").trim().toLowerCase().replace(/([aou])e/g, "$1");
  const kept = new Set(words.flatMap((w) => key(w).split(/[^\p{L}]+/u)));
  const whole = new Map<string, string>();
  const parts = new Map<string, string>();
  const names = new Set<string>();
  const add = (to: Map<string, string>, name: string, code: string) => {
    const had = to.get(key(name));
    to.set(key(name), had && had !== code ? SOMEONE : code);
    names.add(name);
  };
  for (const p of people) {
    const code = p.relation === "me" ? YOU : personCode(p.id);
    for (const name of [p.name, ...p.aliases, ...(p.also ?? []).flatMap((x) => [x.name, ...x.aliases])]) {
      add(whole, name, code);
      const own = name.split(/[^\p{L}'’-]+/u).filter(Boolean);
      // Banks print the last name first as often as not.
      if (own.length === 2) add(whole, `${own[1]} ${own[0]}`, code);
      // What only a bank calls a person can be a few words of its own: a part of that hides nothing the user named, and only what is written like a name.
      const part = (w: string) => w.length > (HAN.test(w) ? 1 : 2) && (p.relation !== "other" || ((/^\p{Lu}/u.test(w) || HAN.test(w)) && own.length < 5 && !kept.has(key(w))));
      if (own.length > 1 && isName(name)) for (const w of own.filter(part)) add(parts, w, code);
    }
  }
  return {
    names: [...names],
    codeOf: (name) => {
      const k = key(name);
      const known = whole.get(k) ?? parts.get(k);
      if (known) return known;
      // "Recipient: Liisa M. Esimerkki": someone known, if all that is known in it is one person.
      const found = new Set(k.split(/[^\p{L}'’-]+/u).flatMap((w) => parts.get(w) ?? whole.get(w) ?? []));
      return found.size === 1 ? [...found][0]! : SOMEONE;
    },
  };
}

/**
 * For a reader whose answer can't be put back (an AI connected over MCP): a person becomes their code, emails, phone
 * numbers and addresses go, and a long number keeps only its last four characters. It goes by the same lists and shapes
 * as the masker, so what that can't tell gets through here too.
 */
export function forOutsideAi<T>(v: T, people: Codes): T {
  const m = masker(people.names);
  const left = (placeholder: string, kind: Kind) => {
    const value = m.restore(placeholder);
    if (value === placeholder) return value;
    if (kind === "PERSON") return people.codeOf(value);
    if (kind !== "NUMBER" || new RegExp(`^${ID_NUMBER.source}$`).test(value)) return `[${kind.toLowerCase()}]`;
    const plain = value.replace(/[^\p{L}\d]/gu, "");
    // The end of a short one (a booking's six letters) is most of it.
    return plain.length > 8 ? `…${plain.slice(-4)}` : "[number]";
  };
  const one = (s: string) => m.mask(s).replace(PLACEHOLDER, left).replace(AGAIN, "$1").replace(INITIAL, "$1");
  // An id of ours inside a text ("no payment has the id ...") is what the next question needs, and a code is done already.
  const clean = (s: string) => s.split(KEPT).map((x, i) => (i % 2 ? x : one(x))).join("");
  // A key can be a name the user chose (a category); the ones a tool writes are small letters and underscores.
  const walk = (x: unknown): unknown =>
    typeof x === "string" ? clean(x) : Array.isArray(x) ? x.map(walk) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [/^[a-z][a-zA-Z_]*$/.test(k) ? k : clean(k), walk(y)])) : x;
  return walk(v) as T;
}
