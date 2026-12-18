import { afterEach, describe, expect, it, vi } from "vitest";
import { brandDomain, isBrandDomain } from "../src/core/brands";
import api from "../src/worker/api";

describe("shop logos", () => {
  it("knows common shops by their bank text, and nothing else", () => {
    expect(brandDomain("PRISMA KAMPPI HELSINKI")).toBe("s-kaupat.fi");
    expect(brandDomain("K-Market Kamppi")).toBe("k-ruoka.fi");
    expect(brandDomain("Wolt")).toBe("wolt.com");
    expect(brandDomain("S-Pankki")).toBe("s-pankki.fi");
    expect(brandDomain("Danske Bank")).toBe("danskebank.fi");
    expect(brandDomain("Revolut Savings")).toBe("revolut.com");
    expect(brandDomain("HSL Mobiili")).toBe("hsl.fi");
    expect(brandDomain("Avara Rent")).toBe("avara.fi");
    expect(brandDomain("Mystery Shop Oy")).toBeNull();
    expect(brandDomain("Wholesale things")).toBeNull();
    expect(brandDomain(null)).toBeNull();
    expect(isBrandDomain("wolt.com")).toBe(true);
    expect(isBrandDomain("evil.example")).toBe(false);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("GET /logo/:domain needs no token, only fetches known shops, and 404s when no source has one", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return url.includes("google") ? new Response("png", { headers: { "content-type": "image/png" } }) : new Response("", { status: 404 });
    });
    const ok = await api.request("/logo/wolt.com", {}, {} as any);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect((await api.request("/logo/evil.example", {}, {} as any)).status).toBe(404);
    expect(fetched).toEqual(["https://www.google.com/s2/favicons?domain=wolt.com&sz=128"]);

    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    expect((await api.request("/logo/hsl.fi", {}, {} as any)).status).toBe(404);
  });
});
