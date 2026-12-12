/**
 * One way to write an API route: read and check the body, check the id, run, turn a
 * thrown error into a 400. Every route used to spell these steps out.
 */
import type { Context, Hono } from "hono";
import { fail, UUID_RE, type AppType } from "./context";

export interface RouteOptions<I> {
  /** Check the JSON body (null when there is none): the value to use, or an error message (400). */
  body?: (raw: any) => I | string;
  /** Path parameters that must be ids. Default: `id`. Pass `[]` for none. */
  ids?: string[];
}

export function route<I = undefined>(
  app: Hono<AppType>,
  method: "get" | "post" | "put" | "patch" | "delete",
  path: string,
  opts: RouteOptions<I>,
  run: (c: Context<AppType>, input: I, id: string) => unknown,
) {
  app[method](path, async (c) => {
    const input = opts.body ? opts.body(await c.req.json().catch(() => null)) : undefined;
    if (typeof input === "string") return c.json({ error: input }, 400);
    const id = c.req.param("id") ?? "";
    for (const p of opts.ids ?? ["id"]) if (c.req.param(p) !== undefined && !UUID_RE.test(c.req.param(p) ?? "")) return c.json({ error: "bad id" }, 400);
    try {
      const out = await run(c, input as I, id);
      return out instanceof Response ? out : c.json(out);
    } catch (e) {
      return fail(c, e);
    }
  });
}
