/** What you told tally: categories, merchant rules, rule things. */
import { merchantRulesOf, type MerchantRule } from "../merchant-rules";
import { knowFrom, patternWords, ruleItems, type RuleItem } from "../know";
import { checkPattern } from "../rule-engine";
import type { CategoryAnswer } from "../report";
import { PLACE } from "../places/read";
import type { Judgment } from "../project";
import { merchantKey } from "../report";
import type { Change } from "../store";
import type { Ledger } from "../view";
import { judge, thingInsert, thingUpdate, thingsOf } from "../view";

/** A category's role (category thing data); a field set to false or null is taken off. */
export interface CategoryRole {
  apart?: boolean;
  everyday?: boolean;
  fixed?: boolean;
  answer?: CategoryAnswer | null;
}

const HABITS = "habits";

export function settingsOps(io: Ledger) {
  async function rules(): Promise<MerchantRule[]> {
    return merchantRulesOf(await io.load());
  }

  return {
    /** What you told tally: people, rules, accounts (see core/know.ts). */
    async know() {
      return knowFrom((await io.load()).things);
    },
    /** How you want your books kept, in your own words: for an AI that has never talked to you. */
    async habits(): Promise<string[]> {
      return thingsOf(await io.load(), "setting").find((t) => t.key === HABITS)?.data.value ?? [];
    },
    async saveHabits(list: string[]) {
      const value = [...new Set(list.map((h) => h.trim()).filter(Boolean))];
      if (value.length > 50 || value.some((h) => h.length > 300)) throw new Error("At most 50 habits, each of 300 characters at most.");
      await io.write([thingInsert({ type: "setting", key: HABITS, name: "Habits", data: { value } })]);
    },
    /** What a category is to you: kept apart, everyday, a fixed cost, or where one of tally's own answers files money (one category per answer). */
    async saveCategory(name: string, set: CategoryRole) {
      const l = await io.load();
      const cats = thingsOf(l, "category");
      const cur = cats.find((t) => t.name === name);
      const data: Record<string, unknown> = { ...(cur?.data ?? {}) };
      for (const k of ["apart", "everyday", "fixed", "answer"] as const) if (k in set) set[k] ? (data[k] = set[k]) : delete data[k];
      const stmts: Change[] = [];
      // One category per answer: giving it to this one takes it from any other.
      if (set.answer) for (const t of cats) if (t.name !== name && t.data.answer === set.answer) { const { answer: _a, ...rest } = t.data; stmts.push(thingUpdate(t.id, { data: rest })); }
      stmts.push(cur ? thingUpdate(cur.id, { data }) : thingInsert({ type: "category", key: name, name, data }));
      await io.write(stmts);
    },
    /**
     * Renames a category everywhere it is used, or merges it into another one when `to` already exists:
     * every row filed under it, open suggestions, merchant rules, rule things and its role. Totals never
     * change (a category is only a label) and past months move with it, so trends stay comparable.
     * Rows, suggestions and merchant rules change in one decision: undo `batch` to put them back.
     */
    async renameCategory(from: string, to: string): Promise<{ rows: number; batch: string }> {
      from = from.trim();
      to = to.trim();
      if (!from || !to || from === to) return { rows: 0, batch: "" };
      const l = await io.load();
      const batch = crypto.randomUUID();
      const stmts: Change[] = [];
      const base = { by: "you" as const, batch, reason: `category ${from} renamed to ${to}` };
      const rows = l.rows.filter((r) => r.category === from);
      for (const r of rows) stmts.push(judge({ ...base, id: r.id, field: "category", value: to }));
      // An open suggestion keeps its own decision, so taking it later files the row under the new name.
      for (const j of l.core.judgments)
        if (j.proposed && !j.undone && j.subjectType === "fact" && j.field === "category" && j.value === from)
          stmts.push(judge({ id: j.subjectId, field: "category", value: to, by: j.by, batch: j.batch ?? null, confidence: j.confidence, reason: j.reason, proposed: true }));
      // What money with a person was for ("a gift") is a category too.
      const said = new Map<string, Judgment>();
      for (const j of l.core.judgments) if (j.subjectType === "fact" && j.field === PLACE && !j.undone && !j.proposed) said.set(j.subjectId, j);
      const filed = new Set(rows.map((r) => r.id));
      for (const j of said.values())
        if (j.value?.category === from) {
          filed.add(j.subjectId);
          stmts.push(judge({ ...base, id: j.subjectId, field: PLACE, value: { ...j.value, category: to } }));
        }
      for (const m of merchantRulesOf(l))
        if (m.category === from) stmts.push(judge({ ...base, subject: "merchant", id: m.merchant, field: "rule", value: { id: m.id, kind: m.kind, category: to, ...(m.to ? { to: m.to } : {}), share: m.share } }));
      for (const t of thingsOf(l, "rule")) {
        const d = t.data as any;
        if (d.list === "category" && d.category === from) stmts.push(thingUpdate(t.id, { data: { ...d, category: to } }));
        else if (d.then?.category === from) stmts.push(thingUpdate(t.id, { data: { ...d, then: { ...d.then, category: to } } }));
      }
      // Monthly payments not charged lately have no row to read the new name from.
      for (const t of thingsOf(l, "merchant")) {
        const recurring = t.data.recurring as { category?: string | null } | undefined;
        if (recurring?.category === from) stmts.push(thingUpdate(t.id, { data: { ...t.data, recurring: { ...recurring, category: to } } }));
      }
      // A rename keeps the role. A merge keeps the target's role, and takes over an answer only if the target has none.
      const cats = thingsOf(l, "category");
      const old = cats.find((t) => t.name === from);
      const into = cats.find((t) => t.name === to);
      if (old) {
        stmts.push({ op: "removeThing", id: old.id });
        if (into) { if (old.data.answer && !into.data.answer) stmts.push(thingUpdate(into.id, { data: { ...into.data, answer: old.data.answer } })); }
        else stmts.push(thingInsert({ type: "category", key: to, name: to, data: old.data, archived: old.archived }));
      }
      await io.write(stmts);
      return { rows: filed.size, batch };
    },
    listRules: rules,
    /** Every rule thing (row, unpaired, category and savings lists), in order, with what it does in words. */
    async listRuleItems() {
      return ruleItems((await io.load()).things);
    },
    /**
     * Turns a rule on or off, moves it one place up or down in its list, or gives a category or savings rule other
     * words (each a pattern). Null when there is no such rule.
     */
    async setRuleItem(id: string, set: { on?: boolean; move?: "up" | "down"; words?: string[] }): Promise<RuleItem | null> {
      const items = ruleItems((await io.load()).things);
      const cur = items.find((r) => r.id === id);
      if (!cur) return null;
      const stmts: Change[] = [];
      if (set.words) {
        if (!cur.words) throw new Error("Only a category or savings rule has words.");
        const words = [...new Set(set.words.map((w) => w.trim()).filter(Boolean))];
        // An empty pattern would match every line.
        if (!words.length) throw new Error("A rule needs at least one word: turn it off instead.");
        for (const w of words) {
          checkPattern(w, `Rule for ${cur.into}`);
          if (patternWords(w).length !== 1 || new RegExp(w, "i").test("")) throw new Error(`"${w}" is not one word to look for.`);
        }
        const data = (await io.load()).things.find((t) => t.id === id)!.data;
        stmts.push(thingUpdate(id, { data: { ...data, pattern: words.join("|") } }));
      }
      if (set.on !== undefined) stmts.push(thingUpdate(id, { archived: !set.on }));
      if (set.move) {
        // Renumber the list 0..n in its shown order, with this rule swapped with its neighbour.
        const list = items.filter((r) => r.list === cur.list);
        const i = list.indexOf(cur);
        const j = set.move === "up" ? i - 1 : i + 1;
        if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
        const things = new Map((await io.load()).things.map((t) => [t.id, t]));
        list.forEach((r, n) => { if (r.order !== n || r === cur) stmts.push(thingUpdate(r.id, { data: { ...things.get(r.id)!.data, order: n } })); });
      }
      await io.write(stmts);
      return ruleItems((await io.load()).things).find((r) => r.id === id)!;
    },
    /**
     * Gives one word of a category rule another category. It gets a rule of its own beside the one it was in, so it
     * stands where it stood against every other rule; before it only where a word left there would catch its lines.
     * Returns the new rule's id, or null when there is no such rule or word. To undo: give the old rule its `words`
     * back and turn the new one off.
     */
    async moveWord(id: string, word: string, category: string): Promise<{ made: string } | null> {
      const things = (await io.load()).things;
      const list = ruleItems(things).filter((r) => r.list === "category");
      const cur = list.find((r) => r.id === id);
      const to = category.trim();
      if (!to) throw new Error("Choose a category.");
      if (!cur?.words!.includes(word)) return null;
      if (cur.into === to) return { made: id };
      const left = cur.words!.filter((w) => w !== word);
      const text = word.replace(/\\b|\^|\$/g, "").replace(/\\(.)/g, "$1");
      const first = left.some((w) => new RegExp(w, "i").test(text));
      const made = crypto.randomUUID();
      const at = list.indexOf(cur) + (first ? 0 : 1);
      const order = new Map([...list.slice(0, at).map((r) => r.id), made, ...list.slice(at).map((r) => r.id)].map((x, n) => [x, n]));
      await io.write([
        ...list.map((r) => {
          const data = { ...things.find((t) => t.id === r.id)!.data, order: order.get(r.id)! };
          if (r !== cur) return thingUpdate(r.id, { data });
          return left.length ? thingUpdate(r.id, { data: { ...data, pattern: left.join("|") } }) : thingUpdate(r.id, { data, archived: true });
        }),
        thingInsert({ id: made, type: "rule", key: `category:${made}`, name: word, data: { list: "category", order: order.get(made)!, pattern: word, category: to } }),
      ]);
      return { made };
    },
    /** Adds the rule for a shop, or replaces the one it had. `batch` is for `undo`, which brings the old one back. */
    async saveRule(rule: Omit<MerchantRule, "id">): Promise<MerchantRule & { batch: string }> {
      const batch = crypto.randomUUID();
      const cur = (await rules()).find((r) => r.merchant === rule.merchant);
      const id = cur?.id ?? crypto.randomUUID();
      const value = { id, kind: rule.kind, category: rule.category ?? null, ...(rule.to ? { to: rule.to } : {}), share: rule.share ?? null };
      await io.write([judge({ subject: "merchant", id: rule.merchant, field: "rule", value, by: "you", batch })]);
      return { ...(await rules()).find((r) => r.id === id)!, batch };
    },
    /** Stops applying a rule, and doesn't ask about that shop again. `batch` is for `undo`; null when there was no such rule. */
    async deleteRule(id: string): Promise<{ batch: string } | null> {
      const batch = crypto.randomUUID();
      const r = (await rules()).find((x) => x.id === id);
      if (!r) return null;
      await io.write([judge({ subject: "merchant", id: r.merchant, field: "rule", value: null, by: "you", batch })]);
      return { batch };
    },
    /** No rule for this shop, and don't ask about one again. `rules.save` still makes one. Returns the batch, for `undo`. */
    async declineRule(merchant: string): Promise<{ batch: string }> {
      const batch = crypto.randomUUID();
      const key = merchantKey(merchant);
      if (!key) throw new Error("merchant must be a shop name");
      await io.write([judge({ subject: "merchant", id: key, field: "rule", value: null, by: "you", batch })]);
      return { batch };
    },
  };
}
