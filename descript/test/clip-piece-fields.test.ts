/**
 * What a piece of a clip keeps of the clip besides its span (lib/clip-piece.ts, keptByPieces), as
 * the Descript app does it (docs/document-format.md, "Splitting and trimming a clip"):
 *
 *   - `channels` and `ignoreAlignment` on every piece;
 *   - the fade-in on the piece that starts the clip, the fade-out on the one that ends it, no fade
 *     on a cut side; a clip only trimmed keeps both;
 *   - volume keyframes as they are: their offsets count on the recording's clock, not from the
 *     clip's start.
 *
 * And undoing any of it gives the clip back exactly. The ops on a composition clip, one by one:
 * test/clip-piece.test.ts.
 */
import { describe, it, expect } from "vitest";
import { cliUndo, editorUndo, shared, storedBreaks } from "./exact-fixtures.js";
import { COMP, freshProject } from "./fst-commit-fuzz-util.js";
import { asRef, asTrack } from "../lib/clock-types.js";
import { keptByPieces } from "../lib/clip-piece.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildCompTrimEdit, buildFillerCutEdit, buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { buildMergeContiguousEdits } from "../lib/lint/rules/tau-contiguous-split.js";
import type { Edit, TauSpec } from "../lib/store/types.js";
import type { AudioSegment, Effect, ResolvedProject, Tau } from "../lib/types.js";

const VOLUME: Effect = { id: "0f0f0f0f-0000-4000-8000-000000000004", type: "volume", keyframes: [{ offset: 1, value: [1] }, { offset: 3, value: [0.5] }], isDisabled: false };
const compTaus = (p: ResolvedProject): Tau[] => p.compositions.find((c) => c.composition.name === COMP)!.composition.timeline.superTau.taus;

/** The fixture with its composition's longest clip carrying all of it. */
const clip = () =>
  shared(
    "clip-fields",
    () => {
      const doc = structuredClone(freshProject().doc);
      const taus = doc.compositions!.find((c) => c.name === COMP)!.timeline.superTau.taus;
      const tau = taus.filter((t) => t.audioSegment?.mediaRefId).sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0];
      tau.ignoreAlignment = true;
      Object.assign(tau.audioSegment!, { channels: "audio", audioFades: { fadeInDuration: 0.5, fadeOutDuration: 0.5 }, effects: [VOLUME] });
      return { p0: resolveProject(doc), id: tau.id, lo: tau.audioSegment!.offset };
    },
    (x) => [x.p0.doc],
  );

const cut = (): Edit[] => {
  const { p0, id, lo } = clip();
  return buildFillerCutEdit(p0, { op: "cut", comp: COMP, tauId: id, s0: asRef(lo + 1), s1: asRef(lo + 1.5) });
};
const trimStart = (): Edit[] => {
  const { p0, id, lo } = clip();
  return buildCompTrimEdit(p0, { op: "trim", comp: COMP, tauId: id, edge: "start", toSrcTime: asRef(lo + 1) });
};

function pieces(edits: Edit[], n: number): Tau[] {
  const { p0, id } = clip();
  const after = compTaus(applyEdits(p0, edits));
  const i = after.findIndex((t) => t.id === id);
  return after.slice(i, i + n);
}

const FADES = { fadeInDuration: 0.5, fadeOutDuration: 0.5 };

describe("a clip cut in two", () => {
  it("fades in on its first piece and out on its last, and not at the cut", () => {
    expect(pieces(cut(), 2).map((t) => t.audioSegment!.audioFades)).toEqual([{ fadeInDuration: 0.5 }, { fadeOutDuration: 0.5 }]);
  });
});

describe("a clip trimmed at its start", () => {
  it("keeps both fades", () => {
    expect(pieces(trimStart(), 1).map((t) => t.audioSegment!.audioFades)).toEqual([FADES]);
  });

  it("keeps its volume keyframes' offsets: they are on the recording's clock", () => {
    const { lo } = clip();
    const [t] = pieces(trimStart(), 1);
    expect(t.audioSegment!.offset).toBeCloseTo(lo + 1, 6);
    expect(t.audioSegment!.effects).toEqual([VOLUME]);
  });
});

describe.each([["cut in two", cut, 2], ["trimmed at its start", trimStart, 1]] as const)("a clip %s", (_name, edits, n) => {
  it("keeps `channels`: an audio-only clip of a video file stays audio-only", () => {
    expect(pieces(edits(), n).map((t) => t.audioSegment!.channels)).toEqual(Array(n).fill("audio"));
  });

  it("keeps `ignoreAlignment`", () => {
    expect(pieces(edits(), n).map((t) => t.ignoreAlignment)).toEqual(Array(n).fill(true));
  });
});

describe("which piece has which fade", () => {
  const video = { fadeInDuration: 1, headTransitionEffect: { id: "h" }, fadeOutDuration: 2, tailTransitionEffect: { id: "t" } };
  const seg = { mediaRefId: "r", offset: asRef(10), duration: 10, audioFades: FADES, videoFades: video };
  const of = (...specs: TauSpec[]) => keptByPieces({ audioSegment: seg }, specs).map((k) => Object.keys({ ...k.audioFades, ...k.videoFades }).map((f) => f.replace(/Duration|TransitionEffect/, "")).join(" "));
  const p = (offset: number, duration: number, mediaRefId = "r"): TauSpec => ({ mediaRefId, offset, duration });
  const silence: TauSpec = { offset: 0, duration: 2, gain: 0 };
  const BOTH = "fadeIn fadeOut head tail", FIRST = "fadeIn head", LAST = "fadeOut tail";

  it.each([
    { name: "a middle piece has neither", specs: [p(10, 3), p(14, 2), p(17, 3)], has: [FIRST, "", LAST] },
    { name: "a silence at the clip's start took its fade-in", specs: [silence, p(12, 8)], has: ["", LAST] },
    { name: "a silence put before the whole clip did not", specs: [silence, p(10, 10)], has: ["", BOTH] },
    { name: "material put back in front of the clip has none", specs: [p(5, 3), p(10, 10)], has: ["", BOTH] },
    { name: "another recording has none", specs: [p(10, 10, "other")], has: [""] },
  ])("$name", ({ specs, has }) => {
    expect(of(...specs)).toEqual(has);
  });
});

describe("a track clip with all of it, silenced inside", () => {
  /** A track clip carrying the fields, a second of it silenced. */
  const scene = () => {
    const doc = structuredClone(storedBreaks().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const tau = taus.find((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 6)!;
    tau.ignoreAlignment = true;
    Object.assign(tau.audioSegment!, { channels: "audio", audioFades: FADES });
    const p0 = applyEdits(resolveProject(doc), []);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const lo = tau.audioSegment!.offset;
    const { edits } = buildTrackRedactBatchEdits(p0, [{ trackMediaRefId: track.mediaRef.id, s0: asTrack(lo + 2), s1: asTrack(lo + 3) }]);
    return { p0, p1: applyEdits(p0, edits), id: tau.id, sceneId: track.scene.id, rows: manualEntriesForEdits(p0, edits, { op: "redact" }) };
  };
  const tausOf = (p: ResolvedProject, sceneId: string) => p.tracks.find((t) => t.scene.id === sceneId)!.scene.timeline.superTau.taus;

  it("keeps them on both sides of the silence, and the undo joins the clip back exactly, both ways", async () => {
    const { p0, p1, id, sceneId, rows } = scene();
    const i = tausOf(p1, sceneId).findIndex((t) => t.id === id);
    const [a, gap, b] = tausOf(p1, sceneId).slice(i, i + 3);
    expect(gap.audioSegment!.mediaRefId).toBeUndefined();
    expect([a, b].map((t) => [t.ignoreAlignment, t.audioSegment!.channels, t.audioSegment!.audioFades])).toEqual([
      [true, "audio", { fadeInDuration: 0.5 }],
      [true, "audio", { fadeOutDuration: 0.5 }],
    ]);
    expect(tausOf(cliUndo(p1, rows).project, sceneId)).toEqual(tausOf(p0, sceneId));
    expect(tausOf(await editorUndo(p1, rows), sceneId)).toEqual(tausOf(p0, sceneId));
  });
});

describe("merging two clips that play through", () => {
  const two = (a: Partial<AudioSegment>, b: Partial<AudioSegment>): Tau[] => [
    Object.assign(makeTau({ text: "one ", mediaRefId: "r", offset: 0, duration: 2 }), { id: "a" }),
    Object.assign(makeTau({ text: "two\n", mediaRefId: "r", offset: 2, duration: 2 }), { id: "b" }),
  ].map((t, i) => (Object.assign(t.audioSegment!, i === 0 ? a : b), t));
  const merged = (taus: Tau[]) => buildMergeContiguousEdits(taus, new Set()).flatMap((e) => (e.type === "replaceTau" ? e.newTaus : []));

  it("fades in as the first and out as the last", () => {
    const [m] = merged(two({ audioFades: { fadeInDuration: 0.5 } }, { audioFades: { fadeOutDuration: 0.3 } }));
    expect(m.audioFades).toEqual({ fadeInDuration: 0.5, fadeOutDuration: 0.3 });
  });

  it("is refused across a fade, or between an audio-only clip and one with its picture", () => {
    expect(merged(two({ audioFades: { fadeOutDuration: 0.5 } }, {}))).toEqual([]);
    expect(merged(two({}, { audioFades: { fadeInDuration: 0.5 } }))).toEqual([]);
    expect(merged(two({ channels: "audio" }, {}))).toEqual([]);
  });
});
