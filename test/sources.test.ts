import { expect, it } from "vitest";
import { SOURCES } from "../src/sources";

it("every shipped source is there", () => {
  expect(SOURCES.map((s) => s.id)).toEqual(["revolut", "revolut-joint", "wise", "spankki", "alipay", "wechat", "cmb", "cmb-card"]);
});
