import { describe, it, expect } from "vitest";
import { wordContaining, sampleAt } from "../lib/lint/rules/tau-energy-cut.js";

const words = [
  { t: 1.0, e: 1.5, w: "games" },
  { t: 1.5, e: 1.8, w: "And" },
];

describe("tau-energy-cut: a cut on a word boundary", () => {
  it("is between words, whichever side of the boundary float noise leaves it", () => {
    for (const t of [1.5, 1.5 - 4.5e-13, 1.5 + 4.5e-13, 1.0 + 1e-12, 1.8 - 1e-12]) expect(wordContaining(words, t)).toBeNull();
  });
  it("inside a word is still inside", () => {
    expect(wordContaining(words, 1.2)?.w).toBe("games");
    expect(wordContaining(words, 1.501)?.w).toBe("And");
  });
  it("the same instant reads the same sample", () => {
    expect(sampleAt(4983.825000000001, 100)).toBe(sampleAt(4983.824999999998, 100));
  });
});
