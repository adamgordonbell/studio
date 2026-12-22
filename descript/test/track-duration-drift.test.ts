import { describe, it, expect } from "vitest";
import { runRule } from "../lib/lint/index.js";
import { driftsUnderGrid, trackDurationDriftRule } from "../lib/lint/rules/track-duration-drift.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { uiEdit } from "./exact-fixtures.js";

describe("track-duration-drift", () => {
  it("flags a duration a hair under a tenth, and nothing else", () => {
    expect(driftsUnderGrid(37.599999999999994)).toBe(true); // what `end - offset` gave for a re-joined 37.6 s clip
    expect(driftsUnderGrid(37.6)).toBe(false); // on the grid
    expect(driftsUnderGrid(37.600000000000006)).toBe(false); // a hair over truncates to the same tenth
    expect(driftsUnderGrid(37.645)).toBe(false); // a cut at a word edge
    expect(driftsUnderGrid(0)).toBe(false);
  });

  it("names the drifted track clip in a document", () => {
    const p = resolveProject(structuredClone(uiEdit().doc)); // a copy: a clip is changed below
    const check = () => runRule(trackDurationDriftRule, p.doc);
    const before = check().length;
    const tau = p.doc.sequenceScenes![0].timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId)!;
    tau.audioSegment!.duration = 47.9 - 1e-13;
    const after = check();
    expect(after.length).toBe(before + 1);
    expect(after.some((i) => (i.data as { tauId: string }).tauId === tau.id)).toBe(true);
  });
});
