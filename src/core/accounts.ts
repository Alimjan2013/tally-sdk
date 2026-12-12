/**
 * Accounts as data. Every fact about an account (does it have a share, is it joint, does it count as
 * cash, how does its balance get read) lives in the user's account things, not in `if (account ===
 * "Revolut Joint")` checks around the code. A new user has none until they add them; the code knows no
 * account by name.
 */
export type AccountKind = "cash" | "savings" | "invested";
export type BalanceSource = "manual" | "statement" | "deposits";

export interface AccountDef {
  /** The name rows and snapshots use. Unique. */
  name: string;
  currency: string;
  /** Your part of this account's money: 1 for yours, 0.5 for one shared with a partner. */
  share: number;
  /** Money in is a contribution from one of the owners, and is split by who sent it. */
  joint: boolean;
  kind: AccountKind;
  /** Bank rows can be imported into it (it has a ledger). */
  ledger: boolean;
  /** It has a balance that is tracked and calibrated. */
  balance: boolean;
  /** How the balance is kept up to date (only for accounts with a balance). */
  source: BalanceSource | null;
  /** Counted as cash when watching for low money. */
  cash: boolean;
  /** Offered as the ledger to import into when connecting a bank. */
  ledgerTarget: boolean;
  /** Offered as the balance to keep up to date when connecting a bank. */
  balanceTarget: boolean;
  note: string;
  hint: string;
  /** For an account without a balance of its own: the balance account money moved here counts toward. */
  balanceAs?: string | null;
  /**
   * Parts the bank shows as accounts of their own (e.g. a Revolut pocket you share with someone). Their
   * rows go into this account with the note "<account> <pocket>", the same note the statement gives them.
   */
  pockets?: string[];
  /** The bank's statement shows a fee apart from the amount (Revolut), so the balance moves by both. */
  feeApart?: boolean;
}

export const acc = (a: Partial<AccountDef> & Pick<AccountDef, "name">): AccountDef => ({
  currency: "EUR", share: 1, joint: false, kind: "cash", ledger: false, balance: false, source: null, cash: false, ledgerTarget: false, balanceTarget: false, note: "", hint: "", ...a,
});


export const rowToAccount = (r: Record<string, any>): AccountDef => ({
  name: r.name, currency: r.currency, share: Number(r.share), joint: !!r.joint, kind: r.kind, ledger: !!r.ledger, balance: !!r.balance,
  source: r.source ?? null, cash: !!r.cash, ledgerTarget: !!r.ledger_target, balanceTarget: !!r.balance_target, note: r.note ?? "", hint: r.hint ?? "",
  ...(r.balance_as ? { balanceAs: r.balance_as } : {}),
  ...(Array.isArray(r.pockets) && r.pockets.length ? { pockets: r.pockets.map(String) } : {}),
  ...(r.fee_apart ? { feeApart: true } : {}),
});

/** Lookups over a list of accounts. Pure, so the same code runs on the table's rows or the defaults. */
export const accountOf = (name: string | null | undefined, defs: AccountDef[]) => (name ? defs.find((a) => a.name === name) : undefined);
/** Your share of a row's amount when nothing else says otherwise. */
export const shareOf = (name: string | null | undefined, defs: AccountDef[]) => accountOf(name, defs)?.share ?? 1;
export const isJoint = (name: string | null | undefined, defs: AccountDef[]) => !!accountOf(name, defs)?.joint;
export const ledgerNames = (defs: AccountDef[]) => defs.filter((a) => a.ledger).map((a) => a.name);
export const balanceAccounts = (defs: AccountDef[]) => defs.filter((a) => a.balance);
export const cashNames = (defs: AccountDef[]) => defs.filter((a) => a.cash).map((a) => a.name);
export const ledgerTargets = (defs: AccountDef[]) => defs.filter((a) => a.ledgerTarget).map((a) => a.name);
/** A bank account can also feed one pocket of an account: "<account> · <pocket>". */
export const POCKET_SEP = " · ";
export const pocketTargets = (defs: AccountDef[]) => defs.flatMap((a) => (a.pockets ?? []).map((p) => `${a.name}${POCKET_SEP}${p}`));
/** Where a ledger target puts rows: the account, and the note pocket rows carry (null for the account itself). */
export function targetOf(target: string): { account: string; pocketNote: string | null } {
  const i = target.indexOf(POCKET_SEP);
  if (i < 0) return { account: target, pocketNote: null };
  const account = target.slice(0, i);
  return { account, pocketNote: `${account} ${target.slice(i + POCKET_SEP.length)}` };
}
export const balanceTargets = (defs: AccountDef[]) => defs.filter((a) => a.balanceTarget).map((a) => a.name);
/** Accounts whose own rows move their balance (a statement or manual account, not one fed only by deposits). */
export const rowBalanceNames = (defs: AccountDef[]) => defs.filter((a) => a.ledger && a.balance && a.source !== "deposits").map((a) => a.name);

/** An account as stored in its thing's data (the inverse of rowToAccount). */
export const accountData = (a: AccountDef, sort: number) => ({
  currency: a.currency, share: a.share, joint: a.joint, kind: a.kind, ledger: a.ledger, balance: a.balance, source: a.source, cash: a.cash,
  ledger_target: a.ledgerTarget, balance_target: a.balanceTarget, note: a.note, hint: a.hint, sort,
  ...(a.balanceAs ? { balance_as: a.balanceAs } : {}),
  ...(a.pockets?.length ? { pockets: a.pockets } : {}),
  ...(a.feeApart ? { fee_apart: true } : {}),
});

const KINDS_OF_ACCOUNT: AccountKind[] = ["cash", "savings", "invested"];
const SOURCES_OF_BALANCE: BalanceSource[] = ["statement", "deposits", "manual"];

/**
 * An account you add or change: name, currency, kind, your share, joint, whether bank rows come into it
 * (`ledger`) and how its balance is kept (`source`, or null for no balance).
 */
export function validateAccount(b: any): AccountDef | string {
  if (b == null || typeof b !== "object") return "body must be a JSON object";
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 60) return "name must be 1 to 60 characters";
  const currency = typeof b.currency === "string" && /^[A-Za-z]{3}$/.test(b.currency) ? b.currency.toUpperCase() : b.currency == null ? "EUR" : null;
  if (!currency) return "currency must be a 3-letter code";
  const kind = b.kind ?? "cash";
  if (!KINDS_OF_ACCOUNT.includes(kind)) return `kind must be one of ${KINDS_OF_ACCOUNT.join(", ")}`;
  const share = b.share ?? (b.joint ? 0.5 : 1);
  if (typeof share !== "number" || share < 0 || share > 1) return "share must be between 0 and 1";
  const source = b.source ?? null;
  if (source !== null && !SOURCES_OF_BALANCE.includes(source)) return `source must be one of ${SOURCES_OF_BALANCE.join(", ")} or null`;
  const pockets = b.pockets ?? [];
  if (!Array.isArray(pockets) || pockets.some((p: unknown) => typeof p !== "string" || !p.trim() || p.length > 40)) return "pockets must be a list of short names";
  const ledger = !!(b.ledger ?? true);
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 200) : "";
  return acc({
    name, currency, kind, share, joint: !!b.joint, ledger, balance: source !== null, source, cash: kind === "cash",
    ledgerTarget: ledger, balanceTarget: source !== null, note, hint: note,
    ...(typeof b.balanceAs === "string" && b.balanceAs.trim() ? { balanceAs: b.balanceAs.trim() } : {}),
    ...(pockets.length ? { pockets: pockets.map((p: string) => p.trim()) } : {}),
  });
}
