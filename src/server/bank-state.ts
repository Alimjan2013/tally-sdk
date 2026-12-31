/** What goes to the bank and comes back with you: signed, so the callback knows the request came from tally, and for whom. */
import { b64url } from "../core/bank/enable-banking";

const enc = new TextEncoder();
const hmacKey = (secret: string) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function signState(secret: string, data: { aspsp: string; country: string; ledger: string }, now = Date.now()): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify({ ...data, t: now })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}

/** The state back from the bank, if tally made it in the last hour. */
export async function readState(secret: string, state: string, now = Date.now()): Promise<{ aspsp: string; country: string; ledger: string | null } | null> {
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64u(sig), enc.encode(payload));
    if (!ok) return null;
    const d = JSON.parse(new TextDecoder().decode(fromB64u(payload)));
    if (typeof d.t !== "number" || now - d.t > 3600_000) return null;
    return { aspsp: String(d.aspsp), country: String(d.country), ledger: typeof d.ledger === "string" ? d.ledger : null };
  } catch {
    return null;
  }
}
