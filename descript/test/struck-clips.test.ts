/**
 * struck-clips.test.ts — a struck composition clip takes no time.
 *
 * The app's own answer, 2026-09-27 (lib/patch-word-edits.ts): striking one word made the export come
 * out at 8:18.6 where it had been 8:19.4, shorter by exactly the clip. So everything after a struck
 * clip plays that much earlier, and every way we have of saying when something plays must agree.
 *
 * `FIXTURES.struck()`: clips of 0–5, 5–10, 10–13 and 15–20 s of one sequence, the second struck.
 */
import { describe, expect, it } from "vitest";
import { compositionSummaries } from "../cli/import-with-commits.js";
import { clipsOf as appClips, type RawScene } from "../lib/app-clips.js";
import { renderAudio } from "../lib/audio/render.js";
import { asComp, asSeq, asTrack } from "../lib/clock-types.js";
import { compSegs, outEnd, seqToCompMapper, tauCompStarts, trackSlots, trackTauStarts } from "../lib/coordinate-clock.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { buildCompRangeDeleteEdits } from "../lib/fst/edits.js";
import { compToX, layoutSegments, xToComp, xToCompHeld } from "../lib/fst/layout.js";
import { runRule } from "../lib/lint/index.js";
import { tauStrikeRule } from "../lib/lint/rules/tau-strike.js";
import { trackClipUnprovenRule } from "../lib/lint/rules/track-clip-unproven.js";
import { listMarkers } from "../lib/markers.js";
import { anchorToCompTime } from "../lib/music-beds.js";
import { extractSeams } from "../lib/seams.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Tau, TrackTau } from "../lib/types.js";
import { FIXTURES, marker, SEQ } from "./edit-table-fixtures.js";

const doc = FIXTURES.struck();
const project = resolveProject(doc);
const comp = project.compositions[0];
const name = comp.composition.name!;
const view = deriveViewSegments(comp, { threshold: 5 });

describe("a struck composition clip takes no time", () => {
  it("as the app has it: what follows starts where it would have, and the length is what is left", () => {
    expect(tauCompStarts(comp.taus)).toEqual([0, 5, 5, 8]);
    expect(tauCompStarts(comp.taus)).toEqual(appClips(comp.composition as unknown as RawScene, () => undefined).map((c) => c.start));
    expect(outEnd(compSegs(comp.taus).at(-1)!)).toBe(13);
    expect(comp.duration).toBe(13);
    expect(compositionSummaries(doc)[0]).toMatchObject({ duration: 13 });
  });

  it("striking one word shortens the composition by that word, to the bit", () => {
    const plain = resolveProject(FIXTURES.plain()).compositions[0];
    expect(plain.duration - comp.duration).toBe(comp.taus[1].audioSegment!.duration);
  });

  it("seams, chapter markers, layers and rendered sound are where it plays", () => {
    expect(extractSeams(project, comp).map((s) => s.compMs)).toEqual([5000, 8000]);
    const marked = FIXTURES.struck();
    marked.compositions[0].timeline.noAudioTrack!.components = [marker("inside", "cut-2", "Inside", 0.001, 3), marker("after", "cut-4", "After", 0.002)];
    expect(listMarkers(resolveProject(marked), name).map((x) => [x.id, x.compTime, x.inTauS, x.spanS])).toEqual([["inside", 5, 0, 3], ["after", 8, 0, 5]]);
    expect(anchorToCompTime(project, comp, { tauId: comp.taus[1].id, location: 3, offsetFromBaseTime: 1 })).toBe(5);
    expect(renderAudio(comp.taus, new Map()).duration).toBe(13);
  });

  it("the strike's own finding is at the splice, and says how much was struck", () => {
    const [row] = runRule(tauStrikeRule, doc);
    expect(row).toMatchObject({ at: { t: 5 }, data: { compTime: 5, duration: 5 } });
    expect(row.message).toContain("(5.00s muted)");
  });

  it("a moment of the sequence that was struck does not play: the nearest place is the splice", () => {
    const { toComp, toCompClamped, stretchToComp } = seqToCompMapper(comp.taus, SEQ);
    expect(toComp(asSeq(7))).toBeNull();
    expect(toCompClamped(asSeq(7))).toEqual({ compTime: 5, outside: true });
    expect(toComp(asSeq(11))).toBe(6);
    expect(stretchToComp(asSeq(6), asSeq(9))).toBeNull();
    expect(stretchToComp(asSeq(4), asSeq(11))).toEqual({ start: 4, end: 6 });
  });
});

describe("the editor", () => {
  const opts = { pxps: 10, collapse: true };
  const laid = { segs: view, layout: layoutSegments(view, opts).layout };

  it("draws a struck clip as wide as it would be if it played, and puts no time in it", () => {
    expect(view.map((s) => s.type)).toEqual(["kept", "struck", "kept", "visible-cut", "kept"]);
    expect(view[1]).toMatchObject({ at: 5, drawn: 5, tauId: comp.taus[1].id });
    expect(laid.layout.slice(0, 3)).toEqual([{ x: 0, w: 50 }, { x: 50, w: 50 }, { x: 100, w: 30 }]);
    expect(xToComp(laid, 75)).toBeNull();
    expect(xToCompHeld(laid, 75)).toBe(5);
    expect(xToComp(laid, 110)).toBe(6);
    expect(compToX(laid, asComp(6))).toBe(110);
  });

  it("deleting across it takes it too; deleting up to it leaves it", () => {
    const after = (t0: number, t1: number) =>
      applyEdits(project, buildCompRangeDeleteEdits(project, { comp: name, t0: asComp(t0), t1: asComp(t1) })).compositions[0].taus.map((t) => [t.audioSegment!.offset, t.audioSegment!.duration, !!t.isBlocked]);
    expect(after(4, 6)).toEqual([[0, 4, false], [11, 2, false], [15, 5, false]]);
    expect(after(4, 5)).toEqual([[0, 4, false], [5, 5, true], [10, 3, false], [15, 5, false]]);
  });
});

describe("a struck clip on a track", () => {
  // Nobody has seen what the app does with one (STRUCK_ON, lib/coordinate-clock.ts): this holds the
  // guess in one place. When it is observed, the constant changes and so does this.
  it("still holds its time", () => {
    const taus = structuredClone(project.tracks[0].scene.timeline.superTau.taus.slice(0, 1)) as TrackTau[];
    const [a] = taus, d = a.audioSegment!.duration;
    const next = { ...structuredClone(a), id: "next", audioSegment: { ...a.audioSegment!, offset: asTrack(0) } };
    a.isBlocked = true;
    expect(trackTauStarts([a, next])).toEqual([0, d]);
    expect(trackSlots([a, next]).map((s) => s.kind)).toEqual(["gap", "audio"]);
  });

  it("is reported, as a sped one is, and nothing else is", () => {
    const with_ = (change: (tau: Tau) => void) => {
      const d = FIXTURES.plain();
      change(d.sequenceScenes![0].timeline.superTau.taus[0]);
      return runRule(trackClipUnprovenRule, d);
    };
    expect(with_(() => {})).toEqual([]);
    expect(with_((t) => (t.isBlocked = true))).toMatchObject([{ data: { struck: 1, sped: 0, seqStart: 0 } }]);
    expect(with_((t) => (t.audioSegment!.speed = 1.5))).toMatchObject([{ data: { struck: 0, sped: 1 } }]);
    expect(runRule(trackClipUnprovenRule, doc)).toEqual([]); // struck in a composition is known
  });
});
