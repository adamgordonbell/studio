/** lib/clip-edge.ts: a cut edge that reads back as itself. */
import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { settledEdge } from "../lib/clip-edge.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";

describe("settledEdge", () => {
  it("reads back as itself, within a few ulps of the edge asked for; the plain edge sometimes does not", () => {
    const rnd = mulberry32(11);
    const full = () => rnd() + rnd() * 2 ** -32; // all 53 bits, as real cut times have
    let plainMisses = 0;
    for (let k = 0; k < 5000; k++) {
      const from = full() * 10, x = from + 0.05 + full() * 100;
      if (from + (x - from) !== x) plainMisses++;
      const e = settledEdge(asRef(from), asRef(x));
      expect(from + (e - from)).toBe(e);
      expect(Math.abs(e - x)).toBeLessThan(1e-11);
    }
    expect(plainMisses, "some plain edges read back elsewhere").toBeGreaterThan(0);
  });
  it("an edge that already reads back is left alone", () => {
    expect(settledEdge(asRef(10), asRef(10.5))).toBe(10.5);
    expect(settledEdge(asRef(0), asRef(36.79097834276501))).toBe(36.79097834276501);
  });
  it("the cut a redo met: 36.454006790938784 after a piece from 3.4417189207486807 reads back as 36.45400679093879", () => {
    const from = 3.4417189207486807, x = 36.454006790938784;
    expect(from + (x - from)).toBe(36.45400679093879);
    expect(settledEdge(asRef(from), asRef(x))).toBe(36.45400679093879);
  });
});
