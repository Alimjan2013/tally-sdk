/** A daily allowance of AI calls per user, and for everyone together: they all run on the key of whoever runs this tally. */
import type { Db } from "./client";

export interface AiLimits {
  /** AI calls one user may start per day (default 100): a receipt read is one, filing 30 unknown payments one or two. */
  AI_CALLS_PER_DAY?: string;
  /** The same for all users together (default 500), the first user apart: it is their key, and others can't use up their share. */
  AI_CALLS_PER_DAY_TOTAL?: string;
}

const limit = (v: string | undefined, otherwise: number) => (v?.trim() && Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : otherwise);

/** fetch for calls to the AI model: each one is counted first, and past the allowance it is answered here with a 429. */
export const countedFetch = (db: Db, env: AiLimits, f: typeof fetch = fetch): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const [r] = await db.query<{ ok: boolean }>("select use_ai_call($1, $2) as ok", [limit(env.AI_CALLS_PER_DAY, 100), limit(env.AI_CALLS_PER_DAY_TOTAL, 500)]);
    if (r?.ok) return f(input, init);
    return Response.json({ error: { message: "Today's AI reading is used up. It works again tomorrow; everything else does now.", type: "tally_limit", param: null, code: null } }, { status: 429 });
  }) as typeof fetch;
