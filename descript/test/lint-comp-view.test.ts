/**
 * lint-comp-view.test.ts — a composition as every rule reads it: its name on a finding, and
 * where each of its clips starts.
 */
import { describe, it, expect } from "vitest";
import { runRule } from "../lib/lint/index.js";
import type { Rule } from "../lib/lint/index.js";
import { tauSuspectGapRule } from "../lib/lint/rules/tau-suspect-gap.js";
import { tauPertrackSourceRule } from "../lib/lint/rules/tau-pertrack-source.js";
import { tauStrikeRule } from "../lib/lint/rules/tau-strike.js";
import { compositionOf } from "../lib/lint/subject.js";
import { compViews } from "../lib/lint/comp-view.js";
import type { DescriptDocument } from "../lib/types.js";

const clip = (id: string, ref: string, offset: number, extra: object = {}, seg: object = {}) => ({
  id,
  text: { string: "word\n", attributes: [] },
  audioSegment: { mediaRefId: ref, offset, duration: 4, ...seg },
  ...extra,
});

/** One unnamed composition with a clip for each rule to report: struck, repeated id, a track's own
 *  recording, words covering only its start; the first clip plays at double speed. */
const DOC = {
  compositions: [
    {
      id: "c",
      timeline: {
        superTau: {
          taus: [clip("a", "seq", 0, {}, { speed: 2 }), clip("b", "seq", 10, { isBlocked: true }), clip("b", "seq", 20), clip("d", "track", 30), clip("e", "seq", 40)],
        },
      },
    },
  ],
  sequenceScenes: [{ id: "s", timeline: { superTau: { taus: [clip("t", "track", 0)] } } }],
  mediaLibrary: {
    mediaRefs: [
      { id: "seq", voiceover: { metadata: { alignment: [0, 10, 20, 40].map((t) => ({ startTime: t, endTime: t + 1, word: "word" })) } } },
      { id: "track", displayName: "adam" },
    ],
  },
} as unknown as DescriptDocument;

describe("a composition as the rules read it", () => {
  it("every rule files a finding in a composition under its id", () => {
    const mix = new Map(["seq", "track"].map((ref) => [ref, { rms: new Float64Array(6000).fill(0.3), hz: 100 }]));
    for (const rule of [tauStrikeRule, tauSuspectGapRule, tauPertrackSourceRule] as Rule[]) {
      const rows = runRule(rule, DOC, { mix });
      expect(rows.length, rule.name).toBeGreaterThan(0);
      for (const r of rows) expect(compositionOf(r.subject), rule.name).toBe("c");
    }
  });

  it("a clip's place counts a sped-up clip before it at the length it plays", () => {
    expect(runRule(tauPertrackSourceRule, DOC)[0].data.seqOffset).toBe(2 + 4); // and the struck one after it at nothing
  });

  it("a seam is between two clips of one recording that play side by side; its gap is what was removed", () => {
    const [view] = compViews(DOC);
    expect(view.starts).toEqual([0, 2, 2, 6, 10]);
    expect(view.isCut).toBe(true);
    // "b" is struck: the first clip runs on into the third
    expect(view.heard.map((c) => c.index)).toEqual([0, 2, 3, 4]);
    expect(view.heard.map((c) => view.seamAt(c, "end")?.gap ?? null)).toEqual([16, null, null, null]);
    expect(view.seamAt(view.heard[1], "start")).toMatchObject({ gap: 16, beside: { index: 0 }, overStruck: true });
  });
});
