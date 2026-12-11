/**
 * spread-crosstalk-select.test.ts — the batch crosstalk resolver's DECISION policy.
 *
 * `selectSpread` is the pure core of `descript edit spread-crosstalk`: given one
 * crosstalk lint row's payload, which direction (if any) do we auto-apply? The full
 * pipeline (lint → apply → revert) is validated by the reproducible dry-run on the
 * backup of a full two-speaker episode; it needs 785MB of per-track WAVs, so it
 * isn't a committed fixture. This locks the genuinely new logic that lives in this
 * module and nothing else: the no-words guard, the no-offer skip, and cheapest-first
 * direction ordering (which drives the fallback in computeSpreadCrosstalk).
 */

import { describe, it, expect } from "vitest";
import { selectSpread, type CrosstalkData } from "../lib/spread-crosstalk-edits";

const base: CrosstalkData = { srcStart: 10, srcEnd: 11, text: "does tie into", runWords: 3 };

describe("selectSpread — crosstalk auto-resolve policy", () => {
  it("picks the cheaper direction first, keeps the other as fallback", () => {
    const { offers, skip } = selectSpread({
      ...base,
      spreads: [
        { first: "adam", second: "don", d: 3.7 },
        { first: "don", second: "adam", d: 0.5 },
      ],
    });
    expect(skip).toBeUndefined();
    expect(offers.map((o) => o.d)).toEqual([0.5, 3.7]); // cheapest first
    expect(offers[0].second).toBe("adam"); // the mover in the cheap direction
  });

  it("skips a wordless run (laugh / nonverbal) even when spread offers exist", () => {
    const laugh = selectSpread({ ...base, text: "", runWords: 0, spreads: [{ first: "adam", second: "don", d: 0.4 }] });
    expect(laugh.skip).toMatch(/no-words/);
    const zeroWords = selectSpread({ ...base, text: "  ", runWords: 0, spreads: [{ first: "adam", second: "don", d: 0.4 }] });
    expect(zeroWords.skip).toMatch(/no-words/);
  });

  it("skips a row with no resolvable spread offer", () => {
    const { skip } = selectSpread({ ...base, spreads: [] });
    expect(skip).toMatch(/no spread offer/);
  });

  it("a single offer is usable (no fallback, no skip)", () => {
    const { offers, skip } = selectSpread({ ...base, spreads: [{ first: "adam", second: "don", d: 1.2 }] });
    expect(skip).toBeUndefined();
    expect(offers).toHaveLength(1);
  });
});
