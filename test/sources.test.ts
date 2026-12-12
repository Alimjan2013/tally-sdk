import { knowFor, tellTally } from "./helpers/know";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseStatement } from "../src/core/parsers";
import { statementBalances } from "../src/core/balances";
import { detectSource, getSource, SOURCES } from "../src/sources";
import { mockSource, wrapSource } from "./helpers/sources";
import { ingest } from "../src/core/ingest";
import { neonStore } from "../src/core/db/neon-store";
import type { RawRow } from "../src/core/types";
import { testDb } from "./helpers/pglite";

const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");
const know = knowFor({ self: /meikalainen|matti/i, partner: /virtanen|liisa/i });

describe("sources", () => {
  it("every shipped source follows the v1 contract", () => {
    for (const s of SOURCES) {
      expect(s.specificationVersion).toBe("v1");
      expect(s.id).toBeTruthy();
      expect(typeof s.doParse).toBe("function");
      // A source that says it reads a closing balance must be able to give one.
      expect(!!s.doBalances).toBe(s.capabilities.closingBalance);
    }
    expect(SOURCES.map((s) => s.id)).toEqual(["revolut", "revolut-joint", "wise", "spankki"]);
  });

  it("parses and reads balances the same as before", () => {
    for (const [id, file] of [["revolut", "revolut-personal.csv"], ["revolut-joint", "revolut-joint.csv"], ["wise", "wise-eur.csv"], ["spankki", "spankki.csv"]] as const) {
      const text = load(file);
      expect(getSource(id)!.doParse(text)).toEqual(parseStatement(id, text));
      expect(getSource(id)!.doBalances?.(text) ?? []).toEqual(statementBalances(id, text));
    }
  });

  it("picks the source from the file, and returns none for other files", () => {
    expect(detectSource("a.csv", load("wise-cny.csv"))?.id).toBe("wise");
    expect(detectSource("a.csv", load("spankki.csv"))?.id).toBe("spankki");
    expect(detectSource("a.csv", "foo,bar\n1,2\n")).toBeNull();
  });

  it("middleware reshapes the raw lines and leaves the rest of the source alone", () => {
    const base = mockSource({ rows: [{ importId: "a", account: "Revolut", date: "2026-11-02", name: "BALANCE-12 Prisma", amount: -5, currency: "EUR", amountEur: -5, fee: 0, bankType: "Card Payment" } as RawRow] });
    const wrapped = wrapSource(base, { name: "strip-prefix", transformRows: (rows) => rows.map((r) => ({ ...r, name: r.name.replace(/^BALANCE-\d+ /, "") })) });
    expect(wrapped.doParse("")[0].name).toBe("Prisma");
    expect(wrapped.id).toBe(base.id);
    expect(base.doParse("")[0].name).toBe("BALANCE-12 Prisma");
  });

  it("a mock source runs through ingest like any other", async () => {
    const db = await testDb({ empty: true });
    await tellTally(db);
    const store = neonStore(db, { fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch });
    const src = mockSource({ rows: [{ importId: "m1", account: "Revolut", date: "2026-11-02", name: "Prisma", amount: -5, currency: "EUR", amountEur: -5, fee: 0, bankType: "Card Payment" } as RawRow] });
    expect(await ingest({ store }, src.doParse(""))).toMatchObject({ created: 1 });
  });
});
