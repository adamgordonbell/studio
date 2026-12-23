/**
 * merge-moves-marker.test.ts — a marker on a tau that a contiguous merge absorbs lands on
 * the same word inside the merged tau, not at the start of the next clip.
 *
 * The merge removes the marker's tau and widens its predecessor over it, so the anchor's
 * old neighbourhood (the taus strictly between its surviving neighbours) is empty. The
 * reanchor used to fall through to "start of the surviving successor" — on 124b draft2
 * that moved six section markers a clip late. A neighbour that covers the word now takes it.
 */

import { plus } from "../lib/clock-types.js";
import type { RefT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { backup } from "./exact-fixtures.js";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { computeMergeContiguousEdits } from "../lib/merge-contiguous-edits";
import { computeContiguousSplits } from "../lib/lint/rules/tau-contiguous-split";
import { applyEdits } from "../lib/store/apply-edits";
import type { ResolvedProject, Tau } from "../lib/types";
import { compositionOf } from "../lib/lint/subject.js";

const COMP = "test-merge-marker";

async function load(): Promise<ResolvedProject> {
  const project = await backup("120/120-sequence-small.debackup");
  return applyEdits(project, computeCreateCompositionEdits(project, { compositionName: COMP }).edits);
}

const comp = (p: ResolvedProject) => p.compositions.find((c) => c.composition.name === COMP)!;

describe("contiguous merge carries a marker on an absorbed tau", () => {
  it("lands the marker on the merged tau at the seam's word", async () => {
    let p = await load();
    const whole = comp(p).taus.find((t) => t.audioSegment?.mediaRefId)!;
    const seg = whole.audioSegment!;
    // Split the clip at two word starts into three contiguous pieces.
    const words = (p.sequenceWordsById.get(seg.mediaRefId!) ?? []).filter((w) => w.startTime > seg.offset + 5);
    const [w1, w2] = [words[10], words[40]];
    const piece = (from: RefT, to: RefT) => ({ mediaRefId: seg.mediaRefId!, offset: from, duration: to - from, gain: seg.gain, speed: seg.speed, suppressAutoMerge: true });
    p = applyEdits(p, [{ type: "replaceTau", tauId: whole.id, newTaus: [
      piece(seg.offset, w1.startTime), piece(w1.startTime, w2.startTime), piece(w2.startTime, plus(seg.offset, seg.duration)),
    ] }]);
    const [, mid] = comp(p).taus as Tau[];
    const tl = comp(p).composition.timeline as unknown as { noAudioTrack?: { components: unknown[] } };
    tl.noAudioTrack = { components: [{ type: "markerComponent", id: "m-1", text: "Section", tauAnchor: { tauId: mid.id, location: 0 } }] };
    p = resolveProject(p.doc);

    // The marker no longer pins the seam: one run of three, mergeable.
    const found = computeContiguousSplits(p.doc).filter((i) => compositionOf(i.subject) === p.compositions.find((c) => c.composition.name === COMP)!.composition.id);
    expect(found).toHaveLength(1);
    expect((found[0].data as { mergeable: boolean }).mergeable).toBe(true);

    const merged = applyEdits(p, computeMergeContiguousEdits(p, { compositionName: COMP }).edits);
    const taus = comp(merged).taus;
    expect(taus).toHaveLength(1);
    const anchor = (comp(merged).composition.timeline as unknown as { noAudioTrack: { components: { tauAnchor: { tauId: string; location: number } }[] } })
      .noAudioTrack.components[0].tauAnchor;
    expect(anchor.tauId).toBe(taus[0].id);
    const text = taus[0].text!.string;
    expect(anchor.location).toBeGreaterThan(0);
    expect(text.slice(anchor.location).trimStart().toLowerCase().startsWith(w1.bare.toLowerCase())).toBe(true);
  });
});
