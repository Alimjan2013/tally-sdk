import { Hono } from "hono";
import { isBrandDomain } from "../../core/brands";
import type { AppType } from "../context";

/**
 * GET /api/logo/:domain -> the shop's logo (its site icon), for shops listed in core/brands.ts.
 * Public, like any image: it only answers for known shop domains, and nothing about you is sent.
 * The Worker fetches it (Google's favicon service, then DuckDuckGo's) so the browser never talks to
 * them, and the edge cache keeps it for 30 days. 404 when there is no logo: the app shows letters.
 */
export const logoRoutes = new Hono<AppType>();

const SOURCES = [
  (d: string) => `https://www.google.com/s2/favicons?domain=${d}&sz=128`,
  (d: string) => `https://icons.duckduckgo.com/ip3/${d}.ico`,
];
const MONTH = 30 * 86_400;

logoRoutes.get("/logo/:domain", async (c) => {
  const domain = c.req.param("domain").toLowerCase();
  if (!isBrandDomain(domain)) return c.body(null, 404);
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = new Request(`https://tally-logo.cache/${domain}`);
  const hit = await cache?.match(key);
  if (hit) return hit;
  for (const source of SOURCES) {
    const res = await fetch(source(domain), { redirect: "follow" }).catch(() => null);
    if (!res?.ok || !(res.headers.get("content-type") ?? "").startsWith("image/")) continue;
    const out = new Response(await res.arrayBuffer(), {
      headers: { "content-type": res.headers.get("content-type")!, "cache-control": `public, max-age=${MONTH}, immutable` },
    });
    await cache?.put(key, out.clone());
    return out;
  }
  return c.body(null, 404, { "cache-control": "public, max-age=86400" });
});
