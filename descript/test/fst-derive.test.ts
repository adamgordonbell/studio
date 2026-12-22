import { asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { deriveViewSegments, loadCompSegments } from "../lib/fst/derive-segments";
import type { ResolvedComposition, Tau } from "../lib/types";

/**
 * Folded Source Timeline — derivation unit tests (layout: client-fold-layout.test.ts).
 * Parity target is fst.py's `_load_comp` / `_version` / `derive`.
 */

let _id = 0;
function kept(mediaRefId: string, offset: number, duration: number, text = "word"): Tau {
  return { id: `k${_id++}`, text: { string: text, attributes: [] }, audioSegment: { mediaRefId, offset: asRef(offset), duration } };
}
function silence(duration: number): Tau {
  return { id: `s${_id++}`, text: { string: "", attributes: [] }, audioSegment: { offset: asRef(0), duration } };
}
function textOnly(): Tau {
  return { id: `t${_id++}`, text: { string: "  ", attributes: [] } }; // no audioSegment → dropped
}
function zeroDur(mediaRefId: string): Tau {
  return { id: `z${_id++}`, text: { string: "x", attributes: [] }, audioSegment: { mediaRefId, offset: asRef(0), duration: 0 } };
}
function comp(taus: Tau[]): ResolvedComposition {
  return { name: "test", taus } as unknown as ResolvedComposition;
}

const THRESH = { threshold: 5 };

describe("loadCompSegments — step-0 filter + comp-time accumulation", () => {
  it("drops text-only and zero-duration taus", () => {
    const segs = loadCompSegments(comp([kept("A", 0, 1), textOnly(), zeroDur("A"), kept("A", 1, 2)]));
    expect(segs.length).toBe(2);
    expect(segs[0].outStart).toBe(0);
    expect(segs[0].outEnd).toBe(1);
    expect(segs[1].outStart).toBe(1); // accumulates over kept only; dropped taus don't advance the clock
    expect(segs[1].outEnd).toBe(3);
  });

  it("classifies a mediaRef-less audioSegment as silence", () => {
    const segs = loadCompSegments(comp([silence(0.5)]));
    expect(segs[0].kind).toBe("silence");
  });
});

describe("deriveViewSegments — marker rules between consecutive kept clips", () => {
  it("contiguous same-source clips → no marker", () => {
    const vs = deriveViewSegments(comp([kept("A", 0, 1), kept("A", 1.0, 1)]), THRESH);
    expect(vs.map((s) => s.type)).toEqual(["kept", "kept"]);
  });

  it("small forward gap → visible-cut", () => {
    const vs = deriveViewSegments(comp([kept("A", 0, 1), kept("A", 1.5, 1)]), THRESH);
    expect(vs.map((s) => s.type)).toEqual(["kept", "visible-cut", "kept"]);
    const cut = vs[1];
    if (cut.type !== "visible-cut") throw new Error("expected visible-cut");
    expect(cut.sourceStart).toBe(1);
    expect(cut.sourceEnd).toBe(1.5);
  });

  it("large forward gap → collapsed-skip with duration", () => {
    const vs = deriveViewSegments(comp([kept("A", 0, 1), kept("A", 20, 1)]), THRESH);
    expect(vs.map((s) => s.type)).toEqual(["kept", "collapsed-skip", "kept"]);
    const skip = vs[1];
    if (skip.type !== "collapsed-skip") throw new Error("expected collapsed-skip");
    expect(skip.duration).toBe(19);
  });

  it("backward source jump → jump", () => {
    const vs = deriveViewSegments(comp([kept("A", 10, 1), kept("A", 5, 1)]), THRESH);
    expect(vs.map((s) => s.type)).toEqual(["kept", "jump", "kept"]);
  });

  it("different source → source-change (label via refName)", () => {
    const vs = deriveViewSegments(comp([kept("A", 0, 1), kept("B", 0, 1)]), {
      threshold: 5,
      refName: (id) => (id === "B" ? "narration.wav" : undefined),
    });
    expect(vs.map((s) => s.type)).toEqual(["kept", "source-change", "kept"]);
    const sc = vs[1];
    if (sc.type !== "source-change") throw new Error("expected source-change");
    expect(sc.toName).toBe("narration.wav");
  });

  it("silence breaks adjacency → no marker straddles it", () => {
    const vs = deriveViewSegments(comp([kept("A", 0, 1), silence(0.5), kept("A", 9, 1)]), THRESH);
    expect(vs.map((s) => s.type)).toEqual(["kept", "silence", "kept"]);
  });

  it("threshold controls visible-cut vs collapsed-skip", () => {
    const taus = [kept("A", 0, 1), kept("A", 4, 1)]; // gap 3
    expect(deriveViewSegments(comp(taus), { threshold: 5 })[1].type).toBe("visible-cut");
    expect(deriveViewSegments(comp(taus), { threshold: 1 })[1].type).toBe("collapsed-skip");
  });
});
