/** The secrets in links: "<id of the ledger or event>.<32 random bytes>". The id says where to ask, the rest opens it. Only a hash of it all is stored. */
/** The id of a ledger or an event: it is part of links and file keys, so letters, digits, "_" and "-" only. */
export const ID = /^[\w-]{1,64}$/;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const newToken = (id: string) => `${id}.${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;

/** Whose link it is, or null for something no link ever was. */
export function idOfToken(token: string): string | null {
  const [id, secret, more] = token.split(".");
  return id && ID.test(id) && secret && /^[\w-]{43}$/.test(secret) && more === undefined ? id : null;
}

export async function hashToken(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
