/**
 * cli-history-record.test.ts — `descript edit` removals become revertible History rows.
 *
 * The CLI edit path (fillers, continuers, bleeds, silence) records each removed span to
 * the action log via manualEntriesForEdits, so FST History shows CLI edits alongside the
 * interactive ones. This asserts the contract that makes that useful: one row per removed
 * band, tagged with the op, and each row is revertible through the SAME computeRevert the
 * ↩ button uses (a redact → a "silence" lane, individually restorable).
 */

import { asTrack } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { uiEdit } from "./exact-fixtures.js";
import { buildTrackRedactEdit } from "../lib/fst/edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { computeRevert } from "../lib/fst/revert.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const trackTaus = (p: ResolvedProject, refId: string): Tau[] =>
  p.tracks.find((t) => t.mediaRef.id === refId)!.scene.timeline.superTau.taus;

describe("CLI history recording", () => {
  it("turns a redact into one revertible History row per removed span", () => {
    const p0 = uiEdit();
    // A track with a comfortably long audio tau to redact a mid-span from.
    const tr = p0.tracks.find((t) => trackTaus(p0, t.mediaRef.id).some((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 4))!;
    const refId = tr.mediaRef.id;
    const a0 = trackTaus(p0, refId).find((t) => (t.audioSegment?.duration ?? 0) > 4)!.audioSegment!;
    const s0 = a0.offset! + 1.0;
    const s1 = a0.offset! + 2.0;

    const edits = buildTrackRedactEdit(p0, { op: "redact", clock: "track", track: trackById(refId), s0: asTrack(s0), s1: asTrack(s1) });
    const p1 = applyEdits(p0, edits);

    const entries = manualEntriesForEdits(p0, edits, { op: "redact-bleeds", comp: "whatever" });
    expect(entries.length, "one row per removed band").toBe(1);
    const e = entries[0];
    expect(e.manual).toBe(true);
    expect(e.op).toBe("redact-bleeds");
    expect(e.id, "carries an id (revert handle)").toBeTruthy();
    expect(e.applied?.length).toBe(1);
    expect(e.applied![0].kind).toBe("silence"); // length-preserving redact

    // The row is revertible through the same guard the ↩ button uses.
    const plan = computeRevert(p1, e);
    expect(plan.ok, plan.ok ? "" : plan.reason).toBe(true);
    if (plan.ok) expect(plan.edits.length).toBeGreaterThan(0);
  });

  it("records nothing for edits that remove nothing", () => {
    const p0 = uiEdit();
    expect(manualEntriesForEdits(p0, [], { op: "apply-effects" })).toEqual([]);
  });
});
