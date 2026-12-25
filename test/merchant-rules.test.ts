import { describe, expect, it } from "vitest";
import { ruleFor, validateRule, type MerchantRule } from "../src/core/merchant-rules";

describe("merchant rules", () => {
  it("the most specific rule wins, and a specific rule doesn't cover the plain name", () => {
    const rules: MerchantRule[] = [
      { id: "1", merchant: "kiosk", kind: "Spend", category: "Groceries & Food", share: null },
      { id: "2", merchant: "kiosk corner", kind: "Spend", category: "Dining & Cafes", share: 0.5 },
    ];
    expect(ruleFor("KIOSK CORNER", rules)?.merchant).toBe("kiosk corner");
    expect(ruleFor("KIOSK", [rules[1]])).toBeNull();
  });

  it("a rule is checked, and stored by the shop's key", () => {
    expect(validateRule({ merchant: "KIOSK CORNER 123", kind: "Spend", category: "Groceries & Food" })).toEqual({ merchant: "kiosk corner", kind: "Spend", category: "Groceries & Food", share: null });
    expect(validateRule({ merchant: "", kind: "Spend" })).toMatch(/merchant/);
    expect(validateRule({ merchant: "a shop", kind: "Nope" })).toMatch(/kind/);
    expect(validateRule({ merchant: "a shop", kind: "Spend", share: 2 })).toMatch(/share/);
  });
});
