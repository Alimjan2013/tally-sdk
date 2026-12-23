import { describe, expect, it } from "vitest";
import { roundParts } from "../src";

const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

describe("roundParts", () => {
  it("parts shown in whole euros still make the total", () => {
    expect(roundParts([10.4, 10.4, 10.4])).toEqual([11, 10, 10]);
    expect(roundParts([33.33, 33.33, 33.34])).toEqual([33, 33, 34]);
  });
  it("leftover steps go to the largest remainders", () => {
    expect(roundParts([1.2, 2.7, 3.6])).toEqual([1, 3, 4]); // 7.5 -> 8
  });
  it("cents are exact, including values floats get wrong", () => {
    expect(roundParts([0.29, 0.01, 0.1], 0.01)).toEqual([0.29, 0.01, 0.1]);
  });
  it("negative and mixed parts", () => {
    expect(roundParts([-10.4, -10.4, -10.4])).toEqual([-10, -10, -11]);
    const mixed = roundParts([-120.6, 40.3, 15.55]);
    expect(sum(mixed)).toBe(-65);
  });
  it("adds up for random lists, never more than one step from the exact part", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let n = 0; n < 500; n++) {
      const parts = Array.from({ length: 1 + Math.floor(rand() * 8) }, () => Math.round((rand() - 0.3) * 50000) / 100);
      for (const step of [1, 0.01, 10]) {
        const out = roundParts(parts, step);
        const total = parts.reduce((a, b) => a + Math.round(b * 100), 0);
        const unit = Math.round(step * 100);
        expect(Math.round(sum(out) * 100)).toBe(Math.sign(total) * Math.round(Math.abs(total) / unit) * unit);
        out.forEach((o, i) => expect(Math.abs(o - parts[i]!)).toBeLessThan(step + 1e-9));
      }
    }
  });
  it("rejects a step under a cent", () => {
    expect(() => roundParts([1], 0.001)).toThrow();
  });
});
