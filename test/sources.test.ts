import { expect, it } from "vitest";
import { SOURCES } from "../src/sources";

it("every shipped source is there, and one that says it reads a closing balance can give one", () => {
  for (const s of SOURCES) expect(!!s.doBalances).toBe(s.capabilities.closingBalance);
  expect(SOURCES.map((s) => s.id)).toEqual(["revolut", "revolut-joint", "wise", "spankki", "alipay", "wechat", "cmb", "cmb-card"]);
});
