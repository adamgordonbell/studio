/**
 * reanchor-material.test.ts — the fallback position of an anchor whose word has no time on its
 * recording (a blocked clip here): how much clip material lies before it, with speed left out
 * (lib/store/anchors.ts SavedSourceAnchor.materialBefore). Counting played seconds instead would
 * move the anchor whenever a batch re-speeds a clip before it.
 */

import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { reanchorSourceAnchors, saveSourceAnchors } from "../lib/store/anchors.js";
import type { DescriptDocument, Tau } from "../lib/types.js";

const clip = (id: string, offset: number, duration: number, speed: number, blocked = false): Tau =>
  ({ ...makeTau({ text: "ten chars.", mediaRefId: "ref", offset: asRef(offset), duration, speed }), id, isBlocked: blocked });

/** Where a marker in the middle of the blocked clip lands after the clips are replaced. */
function carried(before: Tau[], after: Tau[]) {
  const marker = { id: "m", tauAnchor: { tauId: "blocked", location: 5 } };
  const timeline = { id: "tl", superTau: { id: "st", taus: before }, cues: { id: "c", components: [marker] } };
  const doc = {
    documentVersion: "134.0.0",
    projectId: "p",
    mediaLibrary: { mediaRefs: [] },
    sequenceScenes: [],
    transcripts: [],
    compositions: [{ id: "comp", name: "Comp", timeline }],
  } as unknown as DescriptDocument;
  const project = resolveProject(doc);
  const saved = saveSourceAnchors(project);
  expect(saved).toHaveLength(1);
  timeline.superTau.taus = after;
  reanchorSourceAnchors(project, saved);
  return marker.tauAnchor;
}

describe("an anchor carried by the clip material before it", () => {
  it.each([[1, 1], [2, 2], [1, 2], [2, 1], [4, 0.5]])("stays at its character when the clip before it goes from speed %d to %d", (was, now) => {
    const after = [clip("lead'", 0, 10, now), clip("blocked'", 10, 10, 1, true), clip("tail'", 20, 10, 1)];
    expect(carried([clip("lead", 0, 10, was), clip("blocked", 10, 10, 1, true), clip("tail", 20, 10, 1)], after)).toEqual({ tauId: "blocked'", location: 5 });
  });

  it("stays at its character when the clip it is on is sped", () => {
    const after = [clip("lead'", 0, 10, 1), clip("blocked'", 10, 10, 2, true), clip("tail'", 20, 10, 1)];
    expect(carried([clip("lead", 0, 10, 1), clip("blocked", 10, 10, 2, true), clip("tail", 20, 10, 1)], after)).toEqual({ tauId: "blocked'", location: 5 });
  });
});
