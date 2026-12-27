/**
 * remove-fillers-edits.test.ts — the batch auto-apply for free-tier hesitation
 * fillers plus its shared cut arithmetic and the
 * persisted ignore store.
 *
 * Covers the three auto-apply gates (free-tier only, hesitation lexicon only,
 * ignores honoured), the span→clip grouping, and the multi-span replaceTau
 * pieces (merge, slivers, whole-clip removal).
 */

import { asRef, type RefT } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keptPiecesAfterCuts, MIN_TRIM_DUR } from "../lib/fst/edits.js";
import { readIgnores, addIgnore, removeIgnore, isIgnored } from "../lib/fst/ignores.js";
import { planFillerCutSpans, HESITATIONS } from "../lib/remove-fillers-edits.js";
import type { FillerHit } from "../lib/filler-detect.js";
import type { Tau } from "../lib/types.js";
import { asTrackName } from "../lib/id-types";

function tau(id: string, mediaRefId: string | undefined, offset: number, duration: number, speed?: number): Tau {
  return {
    id,
    text: { string: "hello\n", attributes: [] },
    audioSegment: { mediaRefId, offset, duration, ...(speed !== undefined ? { speed } : {}) },
  } as unknown as Tau;
}

// hits as planFillerCutSpans takes them: already on the clip clock
function hit(c0: number, c1: number, text = "um", name = "adam"): FillerHit<RefT> {
  const cutStart = asRef(c0), cutEnd = asRef(c1);
  return {
    speakerId: "s1",
    name: asTrackName(name),
    start: cutStart,
    end: cutEnd,
    cutStart,
    cutEnd,
    text,
    otherTalking: false,
  tiles: [0, 0],
    startKind: "silence",
    endKind: "silence",
    startDb: 2,
    endDb: 2,
    category: "free",
    clean: true,
    conf: "high",
  };
}

// --- keptPiecesAfterCuts ---

describe("keptPiecesAfterCuts", () => {
  const clip = { audioSegment: { mediaRefId: "A", offset: asRef(10.0), duration: 5.0 } };

  it("single interior span → before/after pieces", () => {
    const pieces = keptPiecesAfterCuts(clip, [{ s0: asRef(11.0), s1: asRef(11.5) }]);
    expect(pieces.map((p) => [p.offset, p.duration])).toEqual([
      [10.0, 1.0],
      [11.5, 15.0 - 11.5],
    ]);
    expect(pieces.every((p) => p.mediaRefId === "A" && p.suppressAutoMerge)).toBe(true);
  });

  it("multiple spans in one clip, given out of order", () => {
    const pieces = keptPiecesAfterCuts(clip, [
      { s0: asRef(13.0), s1: asRef(13.4) },
      { s0: asRef(11.0), s1: asRef(11.5) },
    ]);
    expect(pieces.map((p) => [p.offset, p.duration])).toEqual([
      [10.0, 1.0],
      [11.5, 13.0 - 11.5],
      [13.4, 15.0 - 13.4],
    ]);
  });

  it("overlapping/adjacent spans merge into one cut", () => {
    const pieces = keptPiecesAfterCuts(clip, [
      { s0: asRef(11.0), s1: asRef(11.5) },
      { s0: asRef(11.4), s1: asRef(12.0) },
    ]);
    expect(pieces.map((p) => [p.offset, p.duration])).toEqual([
      [10.0, 1.0],
      [12.0, 3.0],
    ]);
  });

  it("edge span degenerates to a trim; kept slivers fold into the cut", () => {
    // span starts exactly at the clip start → no leading piece
    expect(keptPiecesAfterCuts(clip, [{ s0: asRef(10.0), s1: asRef(11.0) }]).map((p) => [p.offset, p.duration])).toEqual([
      [11.0, 4.0],
    ]);
    // leading sliver under MIN_TRIM_DUR is dropped, not kept
    const sliver = keptPiecesAfterCuts(clip, [{ s0: asRef(10.0 + MIN_TRIM_DUR / 2), s1: asRef(11.0) }]);
    expect(sliver.map((p) => [p.offset, p.duration])).toEqual([[11.0, 4.0]]);
  });

  it("spans clamp to the clip; sub-minimum spans are dropped", () => {
    expect(keptPiecesAfterCuts(clip, [{ s0: asRef(9.0), s1: asRef(10.8) }]).map((p) => [p.offset, p.duration])).toEqual([
      [10.8, 15.0 - 10.8],
    ]);
    expect(keptPiecesAfterCuts(clip, [{ s0: asRef(12.0), s1: asRef(12.0 + MIN_TRIM_DUR / 2) }])).toHaveLength(1);
    expect(keptPiecesAfterCuts(clip, [{ s0: asRef(12.0), s1: asRef(12.0 + MIN_TRIM_DUR / 2) }])[0].duration).toBe(5.0);
  });

  it("cuts consuming the whole clip → [] (replaceTau removal)", () => {
    expect(keptPiecesAfterCuts(clip, [{ s0: asRef(10.0), s1: asRef(15.0) }])).toEqual([]);
  });
});

// --- planFillerCutSpans ---

describe("planFillerCutSpans", () => {
  const byId = (cuts: ReturnType<typeof planFillerCutSpans>["byTau"]) => new Map([...cuts].map(([t, spans]) => [t.id, spans]));
  it("groups hits by the kept clip that contains them; uncovered hits drop", () => {
    const taus = [
      tau("t1", "A", 0, 5.0),
      tau("sp", undefined, 0, 1.0), // spacer — never a target
      tau("t2", "A", 8.0, 4.0),
    ];
    const hits = [
      hit(1.0, 1.4), // in t1
      hit(3.0, 3.3), // in t1
      hit(9.0, 9.5), // in t2
      hit(6.0, 6.5), // in the 5-8 hole — already trimmed away
      hit(4.8, 5.2), // straddles t1's end — not wholly inside any clip
    ];
    const { byTau, covered } = planFillerCutSpans(taus, hits);
    expect(covered).toHaveLength(3);
    expect([...byId(byTau).keys()]).toEqual(["t1", "t2"]);
    expect(byId(byTau).get("t1")).toEqual([
      { s0: 1.0, s1: 1.4 },
      { s0: 3.0, s1: 3.3 },
    ]);
    expect(byId(byTau).get("t2")).toEqual([{ s0: 9.0, s1: 9.5 }]);
  });

  it("with refsFor, a hit only lands on clips from its own source (ep125: two sequences, same seconds)", () => {
    // Interview sequence "INT" and narration sequence "NAR" overlap in their own clocks.
    const taus = [tau("nar", "NAR", 0, 10.0), tau("int", "INT", 0, 10.0)];
    const hits = [hit(2.0, 2.4, "um", "gwyn"), hit(5.0, 5.4, "uh", "adam narration")];
    const refs = new Map([["gwyn", new Set(["INT"])], ["adam narration", new Set(["NAR"])]]);
    const { byTau } = planFillerCutSpans(taus, hits, (h) => refs.get(h.name));
    expect(byId(byTau).get("int")).toEqual([{ s0: 2.0, s1: 2.4 }]);
    expect(byId(byTau).get("nar")).toEqual([{ s0: 5.0, s1: 5.4 }]);
    // Without it (the old behaviour), the interview filler cut the narration clip listed first.
    expect(byId(planFillerCutSpans(taus, hits).byTau).get("nar")).toHaveLength(2);
  });

  it("a filler is cut from the clip that plays it, not from a struck or muted copy before it", () => {
    const struck = { ...tau("struck", "A", 0, 5.0), isBlocked: true };
    const muted = tau("muted", "A", 0, 5.0);
    muted.audioSegment!.gain = 0;
    for (const unheard of [struck, muted]) {
      expect([...planFillerCutSpans([unheard, tau("plays", "A", 0, 5.0)], [hit(1.0, 1.4)]).byTau.keys()].map((t) => t.id)).toEqual(["plays"]);
      expect(planFillerCutSpans([unheard], [hit(1.0, 1.4)]).covered).toEqual([]);
    }
  });

  it("skips sub-minimum hit spans", () => {
    const taus = [tau("t1", "A", 0, 5.0)];
    const { covered } = planFillerCutSpans(taus, [hit(1.0, 1.0 + MIN_TRIM_DUR / 2)]);
    expect(covered).toHaveLength(0);
  });
});

// --- hesitation lexicon gate ---

describe("hesitation lexicon", () => {
  it("holds hesitations only — like/right stay editorial", () => {
    for (const w of ["um", "uh", "hmm", "mhm", "er"]) expect(HESITATIONS.has(w)).toBe(true);
    expect(HESITATIONS.has("like")).toBe(false);
    expect(HESITATIONS.has("right")).toBe(false);
  });
});

// --- ignore store ---

describe("fst/ignores", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-ignores-"));
  const pid = "test-project";

  it("round-trips and dedups; matches by rule+speaker+span within epsilon", () => {
    expect(readIgnores(pid, dir)).toEqual([]);
    addIgnore(pid, { rule: "tau-filler", speaker: "adam", s0: asRef(12.345), s1: asRef(12.9), text: "um" }, dir);
    addIgnore(pid, { rule: "tau-filler", speaker: "adam", s0: asRef(12.345), s1: asRef(12.9) }, dir); // dup — dropped
    addIgnore(pid, { rule: "tau-cut-sound", speaker: "don", s0: asRef(100.0), s1: asRef(100.4) }, dir);
    const list = readIgnores(pid, dir);
    expect(list).toHaveLength(2);

    // same finding, float-formatting wobble → still ignored
    expect(isIgnored(list, { rule: "tau-filler", speaker: "adam", s0: 12.3451, s1: 12.8999 })).toBe(true);
    // different rule / speaker / span → not ignored
    expect(isIgnored(list, { rule: "tau-cut-sound", speaker: "adam", s0: 12.345, s1: 12.9 })).toBe(false);
    expect(isIgnored(list, { rule: "tau-filler", speaker: "don", s0: 12.345, s1: 12.9 })).toBe(false);
    expect(isIgnored(list, { rule: "tau-filler", speaker: "adam", s0: 12.5, s1: 12.9 })).toBe(false);
  });

  it("separate projects have separate lists", () => {
    expect(readIgnores("other-project", dir)).toEqual([]);
  });

  it("removeIgnore retracts exactly the matching entry (un-ignore round trip)", () => {
    const before = readIgnores(pid, dir);
    expect(before).toHaveLength(2);
    const after = removeIgnore(pid, { rule: "tau-filler", speaker: "adam", s0: 12.345, s1: 12.9 }, dir);
    expect(after).toHaveLength(1);
    expect(after[0].rule).toBe("tau-cut-sound");
    expect(readIgnores(pid, dir)).toEqual(after); // persisted
    // removing a non-existent entry is a no-op
    expect(removeIgnore(pid, { rule: "tau-filler", speaker: "adam", s0: 1, s1: 2 }, dir)).toHaveLength(1);
  });
});
