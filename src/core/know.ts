/**
 * What you told tally, read from your things: people (who is who), rules, accounts. Nothing here is
 * about one person; the knowledge is data (migration 0013 moved the first owner's into things).
 *
 * A rule thing's data says which list it belongs to and where in it:
 *   { list: "row", order, when, then, why }       decides a new bank row (first match wins)
 *   { list: "unpaired", order, when, then, why }  an own-account transfer with no other side: where it went
 *   { list: "category", order, pattern, category } merchant text -> category ("@merchant" in a row rule)
 *   { list: "savings", order, pattern, account }   text -> savings account ("@savings" in a row rule)
 */
import { rowToAccount, type AccountDef } from "./accounts";
import { aliasHit } from "./names";
import { homeCurrency } from "./currency";
import { timeZoneOf } from "./time-zone";
import { namesMatcher, type Know, type Rule } from "./rule-engine";
import type { Thing } from "./project";
import { categoryTags } from "./report";

export type RuleList = "row" | "unpaired" | "category" | "savings";

const inList = (things: Thing[], list: RuleList) =>
  things
    .filter((t) => t.type === "rule" && !t.archived && t.data.list === list)
    .sort((a, b) => (a.data.order ?? 0) - (b.data.order ?? 0) || a.name.localeCompare(b.name));

const asRule = (t: Thing): Rule => ({ id: t.key ?? t.id, when: t.data.when ?? {}, then: t.data.then, ...(t.data.why ? { why: t.data.why } : {}) });

export function knowFrom(things: Thing[]): Know {
  const aliases = (relation: string) =>
    things.filter((t) => t.type === "person" && !t.archived && t.data.relation === relation).flatMap((t) => (t.data.aliases ?? []) as string[]);
  return {
    me: namesMatcher(aliases("me"), aliasHit),
    partner: namesMatcher(aliases("partner"), aliasHit),
    rules: inList(things, "row").map(asRule),
    unpaired: inList(things, "unpaired").map(asRule),
    categories: inList(things, "category").map((t) => [t.data.pattern, t.data.category]),
    savings: inList(things, "savings").map((t) => [t.data.pattern, t.data.account]),
    accounts: accountsFrom(things),
    currency: homeCurrency(things),
    timeZone: timeZoneOf(things),
    tags: categoryTags(things),
  };
}

export const accountsFrom = (things: Thing[]): AccountDef[] =>
  things
    .filter((t) => t.type === "account")
    .sort((a, b) => (a.data.sort ?? 0) - (b.data.sort ?? 0) || a.name.localeCompare(b.name))
    .map((t) => rowToAccount({ ...t.data, name: t.name }));

/** A rule thing as Settings › Rules shows it: in its list's order, with what it does in words. */
export interface RuleItem {
  id: string;
  list: RuleList;
  order: number;
  on: boolean;
  when: string;
  then: string;
  why: string;
  /** Row and unpaired rules: the rule itself, to say in your own words or language. */
  rule?: Pick<Rule, "when" | "then">;
  /** Category and savings rules: the patterns it looks for, one by one, and the category or account they mean. */
  words?: string[];
  into?: string;
}

/** A pattern's alternatives ("kiosk|corner (shop|store)" is two): only a | outside brackets parts them. */
export function patternWords(pattern: string): string[] {
  const out = [""];
  let depth = 0;
  for (const [part] of pattern.matchAll(/\\.|\[(?:\\.|[^\]\\])*\]|[^]/g)) {
    if (part === "|" && !depth) {
      out.push("");
      continue;
    }
    if (part === "(") depth++;
    if (part === ")") depth--;
    out[out.length - 1] += part;
  }
  return out.filter(Boolean);
}

const LISTS: RuleList[] = ["row", "unpaired", "category", "savings"];
const who = (w: string[]) => w.map((x) => (x === "me" ? "you" : "your partner")).join(" and ");

/** The condition of a row rule in words ("money out on a joint account, bank text matches /kiosk/"). */
export function describeWhen(w: Rule["when"]): string {
  const p: string[] = [];
  if (w.direction) p.push(w.direction === "in" ? "money in" : "money out");
  if (w.joint !== undefined) p.push(w.joint ? "on a joint account" : "not on a joint account");
  if (w.account) p.push(`on ${w.account}`);
  if (w.bankType?.length) p.push(`bank type ${w.bankType.join(" or ")}`);
  if (w.bankTypeNot?.length) p.push(`bank type not ${w.bankTypeNot.join(" or ")}`);
  if (w.name !== undefined) p.push(`bank text matches /${w.name}/`);
  if (w.notesIs !== undefined) p.push(`notes are "${w.notesIs}"`);
  if (w.notesIncludes !== undefined) p.push(`notes include "${w.notesIncludes}"`);
  if (w.currencyNot) p.push(`not in ${w.currencyNot}`);
  if (w.mentionsAll?.length) p.push(`names ${who(w.mentionsAll)}`);
  if (w.mentionsAny?.length) p.push(`names ${w.mentionsAny.length > 1 ? who(w.mentionsAny).replace(" and ", " or ") : who(w.mentionsAny)}`);
  if (w.notesMention?.length) p.push(`notes name ${who(w.notesMention).replace(" and ", " or ")}`);
  return p.length ? p.join(", ") : "any line";
}

/** What a row rule decides, in words ("Move to Savings, needs review"). */
export function describeThen(t: Rule["then"]): string {
  if (t.skip) return "Not yours: left out";
  const to = t.to === "@savings" ? "the savings account the text names" : t.to === "@account" ? "the same account (currency exchange)" : t.to;
  const p = [t.kind + (t.category ? ` · ${t.category === "@merchant" ? "category from the merchant" : t.category}` : "") + (to ? ` to ${to}` : "")];
  if (t.share !== undefined) p.push(`your share ${Math.round(t.share * 100)}%`);
  if (t.amount === "negate") p.push("counted as money out");
  if (t.about) p.push({ "person-out": "money to a person", "person-in": "money from a person", settlement: "a settle-up" }[t.about]);
  if (t.review) p.push("needs review" + (t.review === true ? "" : " when unsure"));
  if (t.note) p.push(`note "${t.note}"`);
  return p.join(", ");
}

export function ruleItems(things: Thing[]): RuleItem[] {
  return things
    .filter((t) => t.type === "rule" && LISTS.includes(t.data.list))
    .sort((a, b) => LISTS.indexOf(a.data.list) - LISTS.indexOf(b.data.list) || (a.data.order ?? 0) - (b.data.order ?? 0) || a.name.localeCompare(b.name))
    .map((t) => {
      const d = t.data;
      const [when, then] =
        d.list === "category" ? [`text matches /${d.pattern}/`, `category ${d.category}`] : d.list === "savings" ? [`text matches /${d.pattern}/`, `savings account ${d.account}`] : [describeWhen(d.when ?? {}), describeThen(d.then ?? {})];
      const parts = d.list === "category" || d.list === "savings" ? { words: patternWords(d.pattern), into: d.category ?? d.account } : { rule: { when: d.when ?? {}, then: d.then } };
      return { id: t.id, list: d.list, order: d.order ?? 0, on: !t.archived, when, then, why: d.why ?? "", ...parts };
    });
}
