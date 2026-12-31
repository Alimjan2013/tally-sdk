/**
 * Enable Banking API client (open banking, PSD2): https://enablebanking.com/docs/api/reference/
 * Every call is signed with a short JWT (RS256) made from the application's private key.
 */
import type { RawRow, Account } from "../types";

export const EB_API = "https://api.enablebanking.com";

export interface EbEnv {
  /** Application id from the Enable Banking Control Panel (the .pem file's name). */
  EB_APP_ID?: string;
  /** The application's private key, PEM (PKCS#8 "PRIVATE KEY" or PKCS#1 "RSA PRIVATE KEY"). */
  EB_PRIVATE_KEY?: string;
}

export const ebReady = (env: EbEnv) => !!env.EB_APP_ID && !!env.EB_PRIVATE_KEY;

export const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (s: string) => b64url(new TextEncoder().encode(s));

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  while (n > 0) (out.unshift(n & 0xff), (n >>= 8));
  return [0x80 | out.length, ...out];
}

/** Wraps a PKCS#1 RSA key in PKCS#8, which is the only private-key form WebCrypto imports. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const algo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLength(pkcs1.length)];
  const body = [0x02, 0x01, 0x00, ...algo, ...octet];
  const total = body.length + pkcs1.length;
  const out = new Uint8Array([0x30, ...derLength(total), ...body, ...pkcs1]);
  return out;
}

export function pemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const isPkcs1 = /BEGIN RSA PRIVATE KEY/.test(pem);
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return isPkcs1 ? pkcs1ToPkcs8(der) : der;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
const importKey = (pem: string) => {
  let k = keyCache.get(pem);
  if (!k) {
    k = crypto.subtle.importKey("pkcs8", pemToPkcs8(pem) as Uint8Array<ArrayBuffer>, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(pem, k);
  }
  return k;
};

/** A JWT for Enable Banking: RS256, kid = application id, valid for an hour. */
export async function ebJwt(env: EbEnv, now = Date.now()): Promise<string> {
  if (!ebReady(env)) throw new Error("Enable Banking is not set up (EB_APP_ID and EB_PRIVATE_KEY secrets).");
  const iat = Math.floor(now / 1000);
  const head = b64urlText(JSON.stringify({ typ: "JWT", alg: "RS256", kid: env.EB_APP_ID }));
  const body = b64urlText(JSON.stringify({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat, exp: iat + 3600 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importKey(env.EB_PRIVATE_KEY!), new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

export class EbError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export function ebClient(env: EbEnv, f: typeof fetch = fetch) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await f(`${EB_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${await ebJwt(env)}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json: any = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!res.ok) throw new EbError(`Enable Banking ${method} ${path.split("?")[0]}: ${res.status} ${json.message || json.error || json.detail || text.slice(0, 200)}`, res.status);
    return json as T;
  }
  return {
    aspsps: (country: string) => call<{ aspsps: Aspsp[] }>("GET", `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal`).then((r) => r.aspsps),
    startAuth: (opts: { aspsp: { name: string; country: string }; redirectUrl: string; state: string; validUntil: string }) =>
      call<{ url: string; authorization_id: string }>("POST", "/auth", {
        access: { valid_until: opts.validUntil },
        aspsp: opts.aspsp,
        state: opts.state,
        redirect_url: opts.redirectUrl,
        psu_type: "personal",
      }),
    createSession: (code: string) => call<EbSession>("POST", "/sessions", { code }),
    deleteSession: (id: string) => call<unknown>("DELETE", `/sessions/${id}`),
    balances: (uid: string) => call<{ balances: EbBalance[] }>("GET", `/accounts/${uid}/balances`).then((r) => r.balances ?? []),
    /** Transactions from date_from on, pending ones too (follows continuation keys to the end). All of them or an error: lines left out here would never be asked for again. */
    async transactions(uid: string, dateFrom: string): Promise<EbTransaction[]> {
      const out: EbTransaction[] = [];
      let key: string | undefined;
      for (let page = 0; page < 500; page++) {
        const q = new URLSearchParams({ date_from: dateFrom, ...(key ? { continuation_key: key } : {}) });
        const r = await call<{ transactions: EbTransaction[]; continuation_key?: string }>("GET", `/accounts/${uid}/transactions?${q}`);
        out.push(...(r.transactions ?? []));
        key = r.continuation_key || undefined;
        if (!key) return out;
      }
      throw new Error("Enable Banking keeps sending more pages of transactions; nothing was read.");
    },
  };
}
export type EbClient = ReturnType<typeof ebClient>;

export interface Aspsp {
  name: string;
  country: string;
  logo?: string;
  beta?: boolean;
  maximum_consent_validity?: number;
}

export interface EbAccount {
  uid: string;
  account_id?: { iban?: string; other?: { identification?: string } };
  name?: string;
  details?: string;
  product?: string;
  currency?: string;
  cash_account_type?: string;
}

export interface EbSession {
  session_id: string;
  accounts: EbAccount[];
  aspsp: { name: string; country: string };
  access?: { valid_until?: string };
}

export interface EbBalance {
  name?: string;
  balance_amount: { amount: string; currency: string };
  balance_type: string;
  reference_date?: string;
}

export interface EbTransaction {
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator: "CRDT" | "DBIT";
  status?: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  creditor_account?: EbAccount["account_id"] | null;
  debtor_account?: EbAccount["account_id"] | null;
  remittance_information?: string[] | null;
  bank_transaction_code?: { description?: string | null } | null;
  reference_number?: string | null;
}

/** The balance tally uses: booked over available (available can include a credit limit). */
export function pickBalance(balances: EbBalance[]): { amount: number; currency: string; date?: string } | null {
  const order = ["CLBD", "ITBD", "ITAV", "CLAV", "XPCD", "OTHR"];
  const rank = (b: EbBalance) => (order.includes(b.balance_type) ? order.indexOf(b.balance_type) : order.length);
  const sorted = [...balances].sort((a, b) => rank(a) - rank(b));
  const b = sorted[0];
  if (!b) return null;
  const amount = Number(b.balance_amount.amount);
  return Number.isFinite(amount) ? { amount, currency: b.balance_amount.currency, date: b.reference_date ?? undefined } : null;
}

const clean = (s?: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

/** A short stable hash, for transactions the bank gives no id. */
async function shortHash(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return b64url(d).slice(0, 16);
}

/**
 * What today's pending (not yet booked) transactions add up to. Some banks (Revolut) take a card payment off
 * the balance the moment it is made, and its row comes only once booked, dated the day it was made. So a
 * pending payment from today is left out of yesterday's balance, like a row booked today; one from an earlier
 * day stays in, since its row will be dated that day.
 */
export function pendingSum(txns: EbTransaction[], today: string): number {
  let sum = 0;
  for (const t of txns) {
    if (!t.status || t.status === "BOOK") continue;
    const date = (t.booking_date || t.value_date || t.transaction_date || today).slice(0, 10);
    const abs = Math.abs(Number(t.transaction_amount.amount));
    if (date >= today && Number.isFinite(abs)) sum += t.credit_debit_indicator === "DBIT" ? -abs : abs;
  }
  return Math.round(sum * 100) / 100;
}

/** An account's number as banks write it, without the spaces. */
export const accountNumber = (a?: EbAccount["account_id"] | null) => (a?.iban || a?.other?.identification || "").replace(/\s+/g, "").toUpperCase() || null;

/** The number of the account on the other side, when the bank gives it. */
export const otherSide = (t: EbTransaction) => accountNumber(t.credit_debit_indicator === "DBIT" ? t.creditor_account : t.debtor_account);

/** A booked bank transaction as a tally row (pending ones are skipped: they can still change). */
export async function toRawRow(t: EbTransaction, account: Account): Promise<RawRow | null> {
  if (t.status && t.status !== "BOOK") return null;
  const date = (t.booking_date || t.value_date || t.transaction_date || "").slice(0, 10);
  const abs = Number(t.transaction_amount.amount);
  // Revolut lists card checks and pocket moves as 0.00 rows: nothing moved, so nothing to import.
  if (!date || !Number.isFinite(abs) || Math.abs(abs) < 0.005) return null;
  const amount = t.credit_debit_indicator === "DBIT" ? -Math.abs(abs) : Math.abs(abs);
  const counterparty = amount < 0 ? clean(t.creditor?.name) : clean(t.debtor?.name);
  const name = counterparty || clean((t.remittance_information ?? []).join(" ")) || clean(t.bank_transaction_code?.description) || "(no description)";
  const id = t.entry_reference || t.transaction_id || (await shortHash([date, amount.toFixed(2), name, (t.remittance_information ?? []).join("|"), t.reference_number ?? ""].join("|")));
  const currency = t.transaction_amount.currency || "EUR";
  const message = clean((t.remittance_information ?? []).join(" "));
  return {
    importId: `eb|${account}|${id}`,
    account,
    date,
    name,
    amount,
    currency,
    fee: 0,
    // A bank's own fee line says so in its reference (Wise: "FEE-TRANSFER-…", "FEE-BALANCE-…"), even when the
    // counterparty (the bank itself) becomes the name; the statement CSV has it as the type FEE.
    bankType: /^FEE-/.test(message) ? "FEE" : amount > 0 ? "IN" : "OUT",
    notes: message && message !== name ? message.slice(0, 300) : undefined,
  };
}
