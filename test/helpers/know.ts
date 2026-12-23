import type { AccountDef } from "../../src/core/accounts";
import { DEMO_ACCOUNTS as DEFAULT_ACCOUNTS } from "../../src/core/demo";
import { knowFrom } from "../../src/core/know";
import { NOBODY, type Know } from "../../src/core/rule-engine";
import { HOUSE_ANSWERS, houseThings, type Kitty } from "./household";
import type { Db } from "../../src/core/db/client";
import { write } from "../../src/core/db/core";
import { thingInsert } from "../../src/core/view";
import { neonStore } from "../../src/core/db/neon-store";

/** The test household as a user who told tally these names and these rules (made-up names). */
export interface TestHousehold {
  self?: RegExp;
  partner?: RegExp;
  employer?: RegExp;
  kitty?: Kitty;
}

export function knowFor(h: TestHousehold = {}, accounts: AccountDef[] = DEFAULT_ACCOUNTS): Know {
  const k = knowFrom(houseThings({ employer: h.employer?.source, kitty: h.kitty }));
  return { ...k, me: h.self ?? NOBODY, partner: h.partner ?? NOBODY, accounts, tags: { apart: [], everyday: [], ...k.tags, answers: { ...HOUSE_ANSWERS } } };
}

/**
 * Writes a test household into a test database the way a user tells tally: the rule pack as rule things,
 * the names as people (relation "me" / "partner" with the names banks print), and the accounts.
 */
export async function tellTally(db: Db, h: { me?: string[]; partner?: string[]; employer?: string; kitty?: Kitty } = {}, accounts: AccountDef[] = DEFAULT_ACCOUNTS) {
  const person = (relation: string, aliases: string[]) => thingInsert({ type: "person", name: relation, data: { relation, aliases } });
  await write(db, [
    ...houseThings({ employer: h.employer, kitty: h.kitty }).map((t) => thingInsert({ type: "rule", key: t.key, name: t.name, data: t.data })),
    ...(h.me ? [person("me", h.me)] : []),
    ...(h.partner ? [person("partner", h.partner)] : []),
    ...Object.entries(HOUSE_ANSWERS).map(([answer, name]) => thingInsert({ type: "category", key: name, name, data: { answer } })),
  ]);
  const store = neonStore(db);
  const have = new Set((await store.accounts.list()).map((a) => a.name));
  for (const a of accounts) if (!have.has(a.name)) await store.accounts.save(a);
}
