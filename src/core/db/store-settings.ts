/** What you told tally: categories, merchant rules, rule things. */
import { merchantRulesOf, type MerchantRule } from "../merchant-rules";
import { knowFrom, ruleItems, type RuleItem } from "../know";
import type { CategoryAnswer } from "../report";
import type { Db } from "./client";
import type { Change } from "../store";
import { load, write } from "./core";
import { judge, thingInsert, thingUpdate, thingsOf } from "../view";

/** A category's role (category thing data); a field set to false or null is taken off. */
export interface CategoryRole {
  apart?: boolean;
  everyday?: boolean;
  answer?: CategoryAnswer | null;
}

export function settingsStore(db: Db) {
  async function rules(): Promise<MerchantRule[]> {
    return merchantRulesOf(await load(db));
  }

  return {
    /** What you told tally: people, rules, accounts (see core/know.ts). */
    async know() {
      return knowFrom((await load(db)).things);
    },
    /** What a category is to you: kept apart, everyday, or where one of tally's own answers files money (one category per answer). */
    async saveCategory(name: string, set: CategoryRole) {
      const l = await load(db);
      const cats = thingsOf(l, "category");
      const cur = cats.find((t) => t.name === name);
      const data: Record<string, unknown> = { ...(cur?.data ?? {}) };
      for (const k of ["apart", "everyday", "answer"] as const) if (k in set) set[k] ? (data[k] = set[k]) : delete data[k];
      const stmts: Change[] = [];
      // One category per answer: giving it to this one takes it from any other.
      if (set.answer) for (const t of cats) if (t.name !== name && t.data.answer === set.answer) { const { answer: _a, ...rest } = t.data; stmts.push(thingUpdate(t.id, { data: rest })); }
      stmts.push(cur ? thingUpdate(cur.id, { data }) : thingInsert({ type: "category", key: name, name, data }));
      await write(db, stmts);
    },
    listRules: rules,
    /** Every rule thing (row, unpaired, category and savings lists), in order, with what it does in words. */
    async listRuleItems() {
      return ruleItems((await load(db)).things);
    },
    /** Turns a rule on or off, or moves it one place up or down in its list. Null when there is no such rule. */
    async setRuleItem(id: string, set: { on?: boolean; move?: "up" | "down" }): Promise<RuleItem | null> {
      const items = ruleItems((await load(db)).things);
      const cur = items.find((r) => r.id === id);
      if (!cur) return null;
      const stmts: Change[] = [];
      if (set.on !== undefined) stmts.push(thingUpdate(id, { archived: !set.on }));
      if (set.move) {
        // Renumber the list 0..n in its shown order, with this rule swapped with its neighbour.
        const list = items.filter((r) => r.list === cur.list);
        const i = list.indexOf(cur);
        const j = set.move === "up" ? i - 1 : i + 1;
        if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
        const things = new Map((await load(db)).things.map((t) => [t.id, t]));
        list.forEach((r, n) => { if (r.order !== n || r === cur) stmts.push(thingUpdate(r.id, { data: { ...things.get(r.id)!.data, order: n } })); });
      }
      await write(db, stmts);
      return ruleItems((await load(db)).things).find((r) => r.id === id)!;
    },
    async saveRule(rule: Omit<MerchantRule, "id">) {
      const cur = (await rules()).find((r) => r.merchant === rule.merchant);
      const id = cur?.id ?? crypto.randomUUID();
      const value = { id, kind: rule.kind, category: rule.category ?? null, ...(rule.to ? { to: rule.to } : {}), share: rule.share ?? null };
      await write(db, [judge({ subject: "merchant", id: rule.merchant, field: "rule", value, by: "you" })]);
      return (await rules()).find((r) => r.id === id)!;
    },
    async deleteRule(id: string) {
      const r = (await rules()).find((x) => x.id === id);
      if (r) await write(db, [judge({ subject: "merchant", id: r.merchant, field: "rule", value: null, by: "you" })]);
    },
  };
}
