/**
 * lint-alignment-suspect-gap.test.ts — a long hole in the sequence's combined words that a
 * track's own words fill: which tracks are read, and how the hole's times print.
 */

import { describe, it, expect } from "vitest";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { isSpacer } from "../lib/spacer.js";
import { alignmentSuspectGapRule } from "../lib/lint/rules/alignment-suspect-gap.js";
import type { DescriptDocument, Tau } from "../lib/types.js";

const word = (w: string, startTime: number) => ({ word: w, startTime, endTime: startTime + 0.4 });
const clip = (offset: number, duration: number): Tau => makeTau({ text: "", mediaRefId: "guest-ref", offset, duration });
const spacer = (duration: number): Tau => makeTau({ text: "", duration, gain: 0 });

/** One guest track, and a combined alignment that has only the words in `combined`. */
function check(taus: Tau[], guest: ReturnType<typeof word>[], combined: ReturnType<typeof word>[]) {
  const doc = {
    documentVersion: "134.0.0",
    projectId: "p",
    mediaLibrary: {
      mediaRefs: [
        { id: "guest-ref", displayName: "Guest", audio: { duration: 300 }, voiceover: { metadata: { alignment: guest } } },
        { id: "combined", displayName: "Interview", audio: { duration: 300, trackSceneIds: ["scene"] }, voiceover: { metadata: { alignment: combined } } },
      ],
    },
    sequenceScenes: [{ id: "scene", name: "Guest", timeline: { id: "tl", superTau: { id: "st", taus } } }],
    transcripts: [],
    compositions: [],
  } as unknown as DescriptDocument;
  return alignmentSuspectGapRule.check({ doc, project: resolveProject(doc) } as Parameters<typeof alignmentSuspectGapRule.check>[0]);
}

const dropped = [word("one", 62), word("two", 63), word("three", 64)];

describe("alignment-suspect-gap", () => {
  it("prints an edge that rounds up to the minute as the minute", () => {
    const [issue] = check([clip(0, 300)], dropped, [word("before", 59.3), word("after", 119.6)]);
    expect(issue.message).toContain("gap 0:01:00–0:02:00;");
  });

  it("reads a track that opens with a spacer", () => {
    // the guest is silenced for the first 10 s: the same clock, one clip later
    expect(isSpacer(spacer(10).audioSegment)).toBe(true);
    const taus = [spacer(10), clip(10, 290)];
    const issues = check(taus, dropped, [word("before", 50), word("after", 80)]);
    expect(issues.map((i) => i.data.fillers)).toEqual([[{ refId: "guest-ref", words: 3 }]]);
  });

  it("does not count words under a spacer", () => {
    expect(check([clip(0, 55), spacer(20), clip(75, 225)], dropped, [word("before", 50), word("after", 80)])).toEqual([]);
  });
});
