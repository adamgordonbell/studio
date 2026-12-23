/**
 * lint-tau-contiguous-split.test.ts — the "elision" seam: two taus playing one
 * source straight through, left behind when a fold edge drag is clamped flush
 * against its neighbour.
 *
 * The load-bearing cases are the NEGATIVES. A rule that over-fires here would
 * propose merges that change playback (a real gap) or change what's heard
 * (a mute boundary), so each non-merge reason gets its own case.
 */

import { asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { computeContiguousSplits } from "../lib/lint/rules/tau-contiguous-split";
import { buildMergeContiguousEdits } from "../lib/merge-contiguous-edits";
import { invertContiguousMerge } from "../lib/fst/action-log";
import { applyEdits } from "../lib/store/apply-edits";
import { resolveProject } from "../lib/doc-helpers";
import { tierEdit } from "./ui-edit-slice.js";
import type { ResolvedProject } from "../lib/types";
import type { DescriptDocument, Tau } from "../lib/types";

const REF = "ref-1";

/** A pair of taus at [0, 1) and [secondOffset, +1), with per-tau overrides. */
function docOf(secondOffset: number, a: Partial<Tau> = {}, b: Partial<Tau> = {}, components?: unknown[], cards?: unknown[]): DescriptDocument {
  const tau = (id: string, offset: number, over: Partial<Tau>): Tau => ({
    id,
    text: { string: `${id} text`, attributes: [] },
    audioSegment: { mediaRefId: REF, offset: asRef(offset), duration: 1, gain: 0, speed: 1, ...(over.audioSegment ?? {}) },
    ...over,
  });
  return {
    documentVersion: 1,
    compositions: [{
      id: "comp-1",
      name: "draft1",
      timeline: {
        superTau: { taus: [tau("tau-a", 0, a), tau("tau-b", secondOffset, b)] },
        ...(components ? { noAudioTrack: { components } } : {}),
        ...(cards ? { cards: { components: cards } } : {}),
      },
    }],
  } as unknown as DescriptDocument;
}

const findings = (doc: DescriptDocument) => computeContiguousSplits(doc);

describe("tau-contiguous-split", () => {
  it("flags an exactly-flush seam as a redundant split", () => {
    const out = findings(docOf(1));
    expect(out).toHaveLength(1);
    expect((out[0].data as { mergeable: boolean }).mergeable).toBe(true);
    expect(out[0].message).toContain("redundant split");
    expect(out[0].severity).toBe("warn");
  });

  it("tolerates sub-millisecond float residue (a clamped drag rarely lands on a clean binary value)", () => {
    expect(findings(docOf(1 + 0.0004))).toHaveLength(1);
  });

  it("IGNORES a real gap — merging 20ms would restore 20ms of removed audio", () => {
    expect(findings(docOf(1.02))).toHaveLength(0);
  });

  it("ignores a different source across the seam (a genuine join)", () => {
    expect(findings(docOf(1, {}, { audioSegment: { mediaRefId: "ref-2", offset: 1, duration: 1 } } as Partial<Tau>))).toHaveLength(0);
  });

  it("ignores a backward seam — a rearrangement, not a split", () => {
    expect(findings(docOf(-1))).toHaveLength(0);
  });

  it("reports but refuses to merge across a mute boundary — that would change what plays", () => {
    const out = findings(docOf(1, {}, { isBlocked: true }));
    expect(out).toHaveLength(1);
    const data = out[0].data as { mergeable: boolean; blocked: string };
    expect(data.mergeable).toBe(false);
    expect(data.blocked).toContain("isBlocked");
  });

  it("refuses to merge across differing speed, gain or speaker", () => {
    for (const over of [
      { audioSegment: { mediaRefId: REF, offset: 1, duration: 1, speed: 1.5 } },
      { audioSegment: { mediaRefId: REF, offset: 1, duration: 1, gain: -6 } },
      { defaultSpeaker: { speakerId: "spk-2" } },
    ] as Partial<Tau>[]) {
      const out = findings(docOf(1, { defaultSpeaker: { speakerId: "spk-1" } }, over));
      expect(out).toHaveLength(1);
      expect((out[0].data as { mergeable: boolean }).mergeable).toBe(false);
    }
  });

  it("a clip with no gain stored plays at full level: it joins one at gain 1, never a muted one", () => {
    const at = (offset: number, gain?: number) => ({ audioSegment: { mediaRefId: REF, offset, duration: 1, ...(gain === undefined ? {} : { gain }) } }) as Partial<Tau>;
    const mergeable = (a: Partial<Tau>, b: Partial<Tau>) => findings(docOf(1, a, b)).map((i) => (i.data as { mergeable: boolean }).mergeable);
    expect(mergeable(at(0), at(1, 0))).toEqual([false]);
    expect(mergeable(at(0, 0), at(1))).toEqual([false]);
    expect(mergeable(at(0), at(1, 1))).toEqual([true]);
    const muted = docOf(1, at(0), at(1, 0)).compositions[0].timeline.superTau.taus;
    expect(buildMergeContiguousEdits(muted, new Set())).toEqual([]);
  });

  // The app puts markers mid-clip (113/116/118: 47 of 58), and applyEdits re-places an
  // absorbed tau's marker on the same word inside the merged one.
  it("merges across a marker — a marker can sit inside a clip", () => {
    const out = findings(docOf(1, {}, {}, [{ type: "markerComponent", tauAnchor: { tauId: "tau-b", location: 0 } }]));
    expect(out).toHaveLength(1);
    expect((out[0].data as { mergeable: boolean }).mergeable).toBe(true);
    expect(out[0].fixable).toBe(true);
  });

  // A card starts a section on a tau boundary the builder keeps split on purpose: the seam
  // is that boundary, so it is neither merged nor reported (ep124 draft2: all 7 seams).
  it("does not report a seam at a card boundary, with or without a marker on it", () => {
    const card = [{ tauAnchor: { tauId: "tau-b", location: 0 } }];
    const marker = [{ type: "markerComponent", tauAnchor: { tauId: "tau-b", location: 0 } }];
    expect(findings(docOf(1, {}, {}, undefined, card))).toHaveLength(0);
    expect(findings(docOf(1, {}, {}, marker, card))).toHaveLength(0);
  });

  it("a card on the HEAD does not stop the merge — the head keeps its id", () => {
    const out = findings(docOf(1, {}, {}, undefined, [{ tauAnchor: { tauId: "tau-a", location: 0 } }]));
    expect(out).toHaveLength(1);
    expect((out[0].data as { mergeable: boolean }).mergeable).toBe(true);
  });

  it("does NOT treat suppressAutoMerge as a blocker — our builder stamps it on every spec", () => {
    const flag = { audioSegment: { mediaRefId: REF, offset: 1, duration: 1, suppressAutoMerge: true } } as Partial<Tau>;
    const out = findings(docOf(1, { audioSegment: { mediaRefId: REF, offset: 0, duration: 1, suppressAutoMerge: true } } as Partial<Tau>, flag));
    expect(out).toHaveLength(1);
    expect((out[0].data as { mergeable: boolean }).mergeable).toBe(true);
  });

  // The FST problems panel reads these keys directly: `compName` scopes a row to the
  // comp on screen (without it a stale pre-edit comp's findings show on every view),
  // and `compTime` is taken at face value as a jump target. A track scene's cumulative
  // tau start is SEQUENCE time, so filing it as compTime would jump to the wrong place.
  it("reports a composition in comp time, keyed by comp name", () => {
    const d = findings(docOf(1))[0].data as Record<string, unknown>;
    expect(d.compName).toBe("draft1");
    expect(d.compTime).toBe(1);
    expect(d.seqStart).toBeUndefined();
  });

  // A POINT, not a range. With an end the panel arms the whole second clip and zooms to
  // fit it, putting the seam at the band's left edge; as a point it zooms deep and centres
  // on the seam, with the listen band widened across the join.
  it("reports the seam as a point — no end, so the jump centres on the boundary", () => {
    const d = findings(docOf(1))[0].data as Record<string, unknown>;
    expect(d.compTimeEnd).toBeUndefined();
    expect(d.seqEnd).toBeUndefined();
  });

  it("reports a track scene in SEQUENCE time, with no compName or compTime", () => {
    const doc = docOf(1);
    (doc as unknown as { sequenceScenes: unknown[] }).sequenceScenes = [
      { id: "scene-x", timeline: (doc.compositions as unknown as { timeline: unknown }[])[0].timeline },
    ];
    (doc as unknown as { compositions: unknown[] }).compositions = [];
    const d = findings(doc)[0].data as Record<string, unknown>;
    expect(d.seqStart).toBe(1);
    expect(d.compName).toBeUndefined();
    expect(d.compTime).toBeUndefined();
  });

  it("does not file raw source offsets under srcStart/srcEnd (those mean sequence-clock to ensureLint)", () => {
    const d = findings(docOf(1))[0].data as Record<string, unknown>;
    expect(d.srcStart).toBeUndefined();
    expect(d.srcEnd).toBeUndefined();
    expect(d.srcOffsetStart).toBe(0);
  });

  it("marks a mergeable composition pair fixable, and a blocked one not", () => {
    expect(findings(docOf(1))[0].fixable).toBe(true);
    expect(findings(docOf(1, {}, { isBlocked: true }))[0].fixable).toBe(false);
  });
});

describe("buildMergeContiguousEdits", () => {
  const tau = (id: string, offset: number, duration: number): Tau => ({
    id,
    text: { string: id, attributes: [] },
    audioSegment: { mediaRefId: REF, offset: asRef(offset), duration, gain: 0, speed: 1 },
  });

  it("collapses a pair into one widened tau plus one removal", () => {
    const taus = [tau("a", 0, 1), tau("b", 1, 2)];
    const edits = buildMergeContiguousEdits(taus, new Set(), ["a"]);
    expect(edits).toHaveLength(2);
    expect(edits[0]).toMatchObject({ type: "replaceTau", tauId: "a" });
    expect((edits[0] as { newTaus: { offset: number; duration: number; text?: string }[] }).newTaus[0])
      .toMatchObject({ offset: 0, duration: 3 });
    // Text is supplied, NOT omitted: applyEdits' carveText would redistribute only the
    // FIRST tau's text across the widened span (this produced 25 text-drift findings on
    // a clone that had zero). The run's texts concatenated are the merged clip's text.
    expect((edits[0] as { newTaus: { text?: string }[] }).newTaus[0].text).toBe("a b");
    expect(edits[1]).toMatchObject({ type: "replaceTau", tauId: "b", newTaus: [] });
  });

  // The ep123 120:11 shape. A stretch of three shares its middle tau between two seams;
  // per-pair edits would put two replaceTaus on "b", and two cannot both land. One head
  // id in, the whole run out — the widening the caller never has to compute.
  it("widens a run of three from ONE head id, never two edits on the shared tau", () => {
    const taus = [tau("a", 0, 1), tau("b", 1, 1), tau("c", 2, 1)];
    const edits = buildMergeContiguousEdits(taus, new Set(), ["a"]);
    expect(edits).toHaveLength(3);
    expect((edits[0] as { newTaus: { duration: number }[] }).newTaus[0].duration).toBe(3);
    const targets = edits.map((e) => (e as { tauId: string }).tauId);
    expect(new Set(targets).size).toBe(3); // every edit hits a distinct tau
    expect(targets.filter((t) => t === "b")).toHaveLength(1);
    // the whole run's text, in order — not just the head tau's
    expect((edits[0] as { newTaus: { text?: string }[] }).newTaus[0].text).toBe("a b c");
  });

  it("spans first-offset to last-end so sub-ms residue can't accumulate along a run", () => {
    const taus = [tau("a", 0, 1), tau("b", 1.0004, 1), tau("c", 2.0009, 1)];
    const edits = buildMergeContiguousEdits(taus, new Set(), ["a"]);
    expect((edits[0] as { newTaus: { duration: number }[] }).newTaus[0].duration).toBeCloseTo(3.0009, 6);
  });

  // Intent is a head id; extent is re-derived from the live taus. A head whose run no
  // longer exists yields nothing rather than merging the nearest thing.
  it("drops a stale head whose run no longer exists", () => {
    expect(buildMergeContiguousEdits([tau("a", 0, 1)], new Set(), ["a"])).toHaveLength(0);
    // "b" is mid-run here, not a head — not a merge target either
    expect(buildMergeContiguousEdits([tau("a", 0, 1), tau("b", 1, 1)], new Set(), ["b"])).toHaveLength(0);
  });

  it("merges every run when no head ids are given (the --fix case)", () => {
    const taus = [tau("a", 0, 1), tau("b", 1, 1), tau("x", 50, 1), tau("y", 51, 1)];
    expect(buildMergeContiguousEdits(taus, new Set())).toHaveLength(4);
  });

  it("stops a run at an anchored non-head tau, and merges the part before it", () => {
    const taus = [tau("a", 0, 1), tau("b", 1, 1), tau("c", 2, 1)];
    const edits = buildMergeContiguousEdits(taus, new Set(["c"]), ["a"]);
    expect(edits).toHaveLength(2);                                     // a+b only
    expect((edits[0] as { newTaus: { duration: number }[] }).newTaus[0].duration).toBe(2);
  });

  // applyEdits reuses the original id for the first new tau, so a marker on the HEAD
  // survives and its char-offset stays valid (merged text starts with the head's text).
  it("still merges when the HEAD is anchored — its id and text prefix survive", () => {
    const taus = [tau("a", 0, 1), tau("b", 1, 1)];
    expect(buildMergeContiguousEdits(taus, new Set(["a"]), ["a"])).toHaveLength(2);
  });

  it("keeps two separate runs separate", () => {
    const taus = [tau("a", 0, 1), tau("b", 1, 1), tau("x", 50, 1), tau("y", 51, 1)];
    const edits = buildMergeContiguousEdits(taus, new Set(), ["a", "x"]);
    expect(edits.filter((e) => (e as { newTaus: unknown[] }).newTaus.length === 1)).toHaveLength(2);
  });
});

/**
 * ONE HISTORY ROW PER RUN — the arithmetic that has to hold for a batch merge to stay
 * reviewable. `manualEntriesForEdits` writes one row per inverse edit, so a batch that
 * collapses N runs must invert to exactly N edits, no more and no fewer.
 *
 * This was misread once as lost work: a document reporting 27 contiguous findings wrote
 * 23 rows, which looked like four merges vanishing. It wasn't — findings on TRACK SCENES
 * are deliberately never merged (their tau ids are referenced by alignmentSource), so
 * they never produce an edit or a row. Rows track COMPOSITION runs, not findings. The
 * second case pins that distinction so the count can't be misread the same way twice.
 */
describe("merge batch → one row per run", () => {
  const tau = (id: string, offset: number, duration: number): Tau => ({
    id,
    text: { string: id, attributes: [] },
    audioSegment: { mediaRefId: REF, offset: asRef(offset), duration, gain: 0, speed: 1 },
  });
  const project = (taus: Tau[]): ResolvedProject => {
    const composition = { id: "comp-1", timeline: { superTau: { taus } } };
    return { doc: { compositions: [composition] }, compositions: [{ composition, taus }], tracks: [] } as unknown as ResolvedProject;
  };

  it("inverts a many-run batch to exactly one edit per run", () => {
    // three runs — lengths 2, 3, 2 — plus an untouched tau between them
    const taus = [
      tau("a", 0, 1), tau("b", 1, 1),
      tau("gap", 90, 1),
      tau("c", 10, 1), tau("d", 11, 1), tau("e", 12, 1),
      tau("f", 30, 1), tau("g", 31, 1),
    ];
    const edits = buildMergeContiguousEdits(taus, new Set());
    const inverse = invertContiguousMerge(project(taus), edits);
    expect(inverse).not.toBeNull();
    expect(inverse).toHaveLength(3);
    // and each inverse restores its whole run, so nothing is silently dropped
    expect(inverse!.map((e) => (e as { newTaus: unknown[] }).newTaus.length)).toEqual([2, 3, 2]);
  });

  it("counts runs, not findings — a track-scene finding yields no edit and no row", () => {
    const doc = {
      documentVersion: 1,
      compositions: [{
        id: "comp-1",
        name: "draft1",
        timeline: { superTau: { taus: [tau("a", 0, 1), tau("b", 1, 1)] } },
      }],
      sequenceScenes: [{
        id: "scene-1",
        timeline: { superTau: { taus: [tau("s1", 0, 1), tau("s2", 1, 1)] } },
      }],
    } as unknown as DescriptDocument;

    const issues = computeContiguousSplits(doc);
    expect(issues).toHaveLength(2); // one comp run + one track-scene run

    const seqOnly = issues.filter((i) => i.subject.is === "clip" && i.subject.of.is === "track");
    expect(seqOnly).toHaveLength(1);
    expect(seqOnly[0].fixable).toBe(false); // never merged, so never a row

    // only the composition run becomes edits, hence exactly one row
    const compTaus = doc.compositions![0].timeline!.superTau!.taus as Tau[];
    const edits = buildMergeContiguousEdits(compTaus, new Set());
    expect(invertContiguousMerge(project(compTaus), edits)).toHaveLength(1);
  });
});

/** An AI-voiced clip carries the voice it is regenerated in (`defaultSpeaker`, lib/overdub.ts). */
describe("merge keeps the speaker", () => {
  it("the merged clip has it, and so do both clips when the merge is undone", () => {
    const doc = structuredClone(tierEdit().doc);
    const taus = doc.compositions![0].timeline.superTau.taus;
    const i = taus.findIndex((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 2);
    const a = taus[i].audioSegment!;
    const speaker = { speakerId: "voice-1" };
    const second = { ...structuredClone(taus[i]), id: "second-half", defaultSpeaker: speaker };
    second.audioSegment = { ...structuredClone(a), offset: asRef(a.offset + 1), duration: a.duration - 1 };
    taus[i].defaultSpeaker = speaker;
    a.duration = 1;
    taus.splice(i + 1, 0, second);
    const p0 = resolveProject(doc);

    const before = p0.compositions[0].taus;
    const edits = buildMergeContiguousEdits(before, new Set(), [before[i].id]);
    const merged = applyEdits(p0, edits);
    expect(merged.compositions[0].taus).toHaveLength(before.length - 1);
    expect(merged.compositions[0].taus[i].defaultSpeaker).toEqual(speaker);

    const undone = applyEdits(merged, invertContiguousMerge(p0, edits)!);
    expect(undone.compositions[0].taus.slice(i, i + 2).map((t) => t.defaultSpeaker)).toEqual([speaker, speaker]);
  });
});
