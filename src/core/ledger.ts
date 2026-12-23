/** Editing ledger rows from the web UI: the kinds a row can have and the checked patch. */
import type { Kind } from "./types";

export const KINDS: Kind[] = ["Spend", "Earn", "Move"];

export interface TxnPatch {
  /** New name to show. The bank's text is kept (bank_text), so imports and rules still work. */
  name?: string;
  /** null clears the kind (only used to undo an edit on a row that had none). */
  kind?: Kind | null;
  category?: string | null;
  /** Move only: the savings or investment account it went to, "person", or null. */
  to?: string | null;
  needsReview?: boolean;
  share?: number;
  /** What a line in another currency is worth in your home currency, when the bank didn't say (signed like the line). */
  amountHome?: number;
  /** Group id, or null to take the row out of its group. */
  group?: string | null;
  /** Trip id, or null to take the trip tag off. */
  trip?: string | null;
  notes?: string;
}

export function validatePatch(body: any): TxnPatch | string {
  const out: TxnPatch = {};
  if (body == null || typeof body !== "object") return "body must be a JSON object";
  if ("kind" in body) {
    if (body.kind !== null && !KINDS.includes(body.kind)) return `kind must be one of ${KINDS.join(", ")}, or null`;
    out.kind = body.kind;
  }
  if ("category" in body) {
    if (body.category !== null && (typeof body.category !== "string" || body.category.length > 100 || body.category.includes(",")))
      return "category must be a short string without commas, or null";
    out.category = body.category ? body.category.trim() : null;
  }
  if ("to" in body) {
    if (body.to !== null && (typeof body.to !== "string" || !body.to.trim() || body.to.length > 100)) return "to must be an account name, \"person\", or null";
    out.to = body.to ? body.to.trim() : null;
  }
  if ("needsReview" in body) {
    if (typeof body.needsReview !== "boolean") return "needsReview must be true or false";
    out.needsReview = body.needsReview;
  }
  if ("share" in body) {
    if (typeof body.share !== "number" || !(body.share >= 0 && body.share <= 1)) return "share must be a number from 0 to 1";
    out.share = body.share;
  }
  if ("amountHome" in body) {
    if (typeof body.amountHome !== "number" || !Number.isFinite(body.amountHome) || Math.abs(body.amountHome) > 1e9) return "amountHome must be a number";
    out.amountHome = body.amountHome;
  }
  if ("group" in body) {
    if (body.group !== null && (typeof body.group !== "string" || !/^[0-9a-z-]{1,40}$/i.test(body.group)))
      return "group must be a group id or null";
    out.group = body.group;
  }
  if ("trip" in body) {
    if (body.trip !== null && (typeof body.trip !== "string" || !/^[0-9a-f-]{36}$/i.test(body.trip))) return "trip must be a trip id or null";
    out.trip = body.trip;
  }
  if ("name" in body) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 200) return "name must be text (1 to 200 characters)";
    out.name = body.name.trim();
  }
  if ("notes" in body) {
    if (typeof body.notes !== "string" || body.notes.length > 2000) return "notes must be text (max 2000 characters)";
    out.notes = body.notes.trim();
  }
  if (!Object.keys(out).length) return "nothing to change";
  return out;
}
