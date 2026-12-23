/**
 * What a piece of a clip keeps of the clip besides its span (lib/clip-piece.ts, keptByPieces), as
 * the Descript app does it (docs/document-format.md, "Splitting and trimming a clip"):
 *
 *   - `channels` and `ignoreAlignment` on every piece;
 *   - the fade-in on the piece that starts the clip, the fade-out on the one that ends it, no fade
 *     on a cut side; an edge moved by a trim keeps its fade;
 *   - the effects on every piece (test/clip-piece.test.ts). Volume keyframes count on the
 *     recording's clock, not from the clip's start, so a trim moves none of them.
 *
 * And undoing any of it gives the clip back exactly. The ops on a composition clip, one by one:
 * test/clip-piece.test.ts. As there, the exact tier runs one case more, on the whole episode.
 */
import { describe, it, expect } from "vitest";
import { cliUndo, editorUndo, shared, storedBreaks } from "./exact-fixtures.js";
import { sliceEdit, sliceStoredBreaks, WHOLE } from "./ui-edit-slice.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { asRef, asTrack } from "../lib/clock-types.js";
import { keptByPieces } from "../lib/clip-piece.js";
import { makeTau, resolveProject, storeWords } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildCompTrimEdit, buildFillerCutEdit, buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { findDuplicateEffectIds } from "../lib/effects.js";
import { buildMergeContiguousEdits } from "../lib/merge-contiguous-edits.js";
import type { Edit, TauSpec } from "../lib/store/types.js";
import type { AudioSegment, Effect, ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const volume = (lo: number) => ({ id: "0f0f0f0f-0000-4000-8000-000000000004", type: "volume", keyframes: [{ offset: lo + 2, value: 1 }, { offset: lo + 3, value: 0.5 }], isDisabled: false }) as unknown as Effect;
const compTaus = (p: ResolvedProject): Tau[] => p.compositions.find((c) => c.composition.name === COMP)!.composition.timeline.superTau.taus;

/** The fixture with its composition's longest clip carrying all of it. */
const clip = () =>
  shared(
    "clip-fields",
    () => {
      const doc = structuredClone(sliceEdit().doc);
      const taus = doc.compositions!.find((c) => c.name === COMP)!.timeline.superTau.taus;
      const tau = taus.filter((t) => t.audioSegment?.mediaRefId).sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0];
      tau.ignoreAlignment = true;
      Object.assign(tau.audioSegment!, { channels: "audio", audioFades: { fadeInDuration: 0.5, fadeOutDuration: 0.5 }, effects: [volume(tau.audioSegment!.offset)] });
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

  it("keeps the volume keyframes inside it where they were: they are on the recording's clock", () => {
    const { lo } = clip();
    const [t] = pieces(trimStart(), 1);
    expect(t.audioSegment!.offset).toBeCloseTo(lo + 1, 6);
    expect(t.audioSegment!.effects).toEqual([volume(lo)]);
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
  const p = (offset: number, duration: number, mediaRefId = "r"): TauSpec => ({ mediaRefId, offset: asRef(offset), duration });
  const silence: TauSpec = { offset: asRef(0), duration: 2, gain: 0 };
  const BOTH = "fadeIn fadeOut head tail", FIRST = "fadeIn head", LAST = "fadeOut tail";

  it.each([
    { name: "a middle piece has neither", specs: [p(10, 3), p(14, 2), p(17, 3)], has: [FIRST, "", LAST] },
    { name: "a silence at the clip's start took its fade-in", specs: [silence, p(12, 8)], has: ["", LAST] },
    { name: "a silence put before the whole clip did not", specs: [silence, p(10, 10)], has: ["", BOTH] },
    { name: "material put back in front of the clip has none", specs: [p(5, 3), p(10, 10)], has: ["", BOTH] },
    { name: "an edge cut off took its fade", specs: [p(12, 8)], has: [LAST] },
    { name: "a piece grown over an edge keeps it", specs: [p(8, 12)], has: [BOTH] },
    { name: "another recording has none", specs: [p(10, 10, "other")], has: [""] },
  ])("$name", ({ specs, has }) => {
    expect(of(...specs)).toEqual(has);
  });

  it("another take from the same recording keeps nothing of the clip it replaces", () => {
    const clip = { audioSegment: { ...seg, channels: "audio" as const }, ignoreAlignment: true };
    expect(keptByPieces(clip, [p(40, 5), p(20, 1)])).toEqual([{}, {}]);
    expect(keptByPieces(clip, [p(12, 2)])).toEqual([{ channels: "audio", ignoreAlignment: true }]);
  });

  it("a trim moves the edges, and the fades with them", () => {
    const kept = keptByPieces({ audioSegment: seg }, [p(12, 2), p(16, 2)], true);
    expect(kept.map((k) => k.audioFades)).toEqual([{ fadeInDuration: 0.5 }, { fadeOutDuration: 0.5 }]);
  });
});

describe("a track clip with all of it, silenced inside", () => {
  /** A track clip carrying the fields, a second of it silenced. */
  const scene = () => {
    const doc = structuredClone(sliceStoredBreaks().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const tau = taus.find((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 6)!;
    tau.ignoreAlignment = true;
    Object.assign(tau.audioSegment!, { channels: "audio", audioFades: FADES });
    const p0 = applyEdits(resolveProject(doc), []);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const lo = tau.audioSegment!.offset;
    const { edits } = buildTrackRedactBatchEdits(p0, [{ track: trackById(track.mediaRef.id), s0: asTrack(lo + 2), s1: asTrack(lo + 3) }]);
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

describe("a track clip with a volume curve, silenced in two places", () => {
  const scene = (episode = sliceStoredBreaks) => {
    const doc = structuredClone(episode().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const tau = taus.find((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 10)!;
    const lo = tau.audioSegment!.offset;
    const FX = { ...volume(lo), keyframes: [{ offset: lo + 1, value: 1 }, { offset: lo + 9, value: 0.3 }] } as unknown as Effect;
    tau.audioSegment!.effects = [FX];
    const p0 = applyEdits(resolveProject(doc), []);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const silence = (p: ResolvedProject, s0: number, s1: number) => {
      const { edits } = buildTrackRedactBatchEdits(p, [{ track: trackById(track.mediaRef.id), s0: asTrack(lo + s0), s1: asTrack(lo + s1) }]);
      return { p: applyEdits(p, edits), rows: manualEntriesForEdits(p, edits, { op: "redact" }) };
    };
    const a = silence(p0, 2, 3);
    const b = silence(a.p, 6, 7);
    const tausOf = (p: ResolvedProject) => p.tracks.find((t) => t.scene.id === track.scene.id)!.scene.timeline.superTau.taus;
    return { p0, p2: b.p, a: a.rows, b: b.rows, tausOf, id: tau.id };
  };

  it("keeps it on every piece, each with ids of its own", () => {
    const { p2, tausOf, id } = scene();
    const i = tausOf(p2).findIndex((t) => t.id === id);
    expect(tausOf(p2).slice(i, i + 5).map((t) => t.audioSegment!.effects?.length ?? 0)).toEqual([1, 0, 1, 0, 1]);
    expect(findDuplicateEffectIds(p2.doc)).toEqual([]);
  });

  it.each([["newest first", ""], ["oldest first", ""], ["both at once", ""], ...(WHOLE ? [["oldest first", "on the whole episode"]] : [])])("undone %s, both ways: the clip as it was %s", async (order, whole) => {
    const { p0, p2, a, b, tausOf } = scene(whole ? storedBreaks : sliceStoredBreaks);
    const log = [...a, ...b];
    const batches = order === "newest first" ? [b, a] : order === "oldest first" ? [a, b] : [log];
    let cli = p2, editor = p2;
    for (const rows of batches) {
      const r = undoRows(cli, rows, { live: new Set(rows.map((x) => x.id)), log });
      expect(r.refused.map((x) => x.why)).toEqual([]);
      cli = r.project;
      expect(findDuplicateEffectIds(cli.doc)).toEqual([]);
      for (const row of [...rows].reverse()) {
        const plan = computeEditorRevert(editor, row, log);
        if (!plan.ok) throw new Error(plan.reason);
        editor = applyEdits(editor, plan.edits);
        expect(findDuplicateEffectIds(editor.doc)).toEqual([]);
      }
    }
    expect(tausOf(cli)).toStrictEqual(tausOf(p0));
    expect(tausOf(editor)).toStrictEqual(tausOf(p0));
  });

  it("is not joined over a curve changed since", () => {
    const { p0, p2, a, b, tausOf, id } = scene();
    const doc = structuredClone(p2.doc);
    const taus = doc.sequenceScenes!.flatMap((s) => s.timeline.superTau.taus);
    const last = taus[taus.findIndex((t) => t.id === id) + 4];
    (last.audioSegment!.effects![0] as unknown as { keyframes: unknown[] }).keyframes = [{ offset: last.audioSegment!.offset, value: 2 }];
    const log = [...a, ...b];
    const r = undoRows(resolveProject(doc), log, { live: new Set(log.map((x) => x.id)), log });
    expect(tausOf(r.project).length).toBe(tausOf(p0).length + 1); // that piece stands alone, the rest are one again
    expect(tausOf(r.project).find((t) => t.id === last.id)!.audioSegment!.effects).toEqual(last.audioSegment!.effects);
  });
});

/** The app gives a clip it finds no words in the text " "; a piece of ours with none has "\n". */
describe("a track clip with no words, silenced inside", () => {
  it.each([" ", "\n", "  "])("the undo gives its blank text back, both ways: %j", async (blank) => {
    const doc = structuredClone(sliceStoredBreaks().p0.doc);
    const scene = doc.sequenceScenes![0];
    const tau = scene.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 10)!;
    const lo = tau.audioSegment!.offset, hi = lo + tau.audioSegment!.duration;
    // its recording has no words over the clip
    const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === tau.audioSegment!.mediaRefId)!;
    storeWords(ref.voiceover!.metadata!, { alignment: ref.voiceover!.metadata!.alignment!.filter((w) => w.endTime <= lo || w.startTime >= hi) });
    tau.text.string = blank;
    const p0 = resolveProject(doc);
    const textOf = (p: ResolvedProject) => p.tracks.find((t) => t.scene.id === scene.id)!.scene.timeline.superTau.taus;
    const silence = (p: ResolvedProject, s0: number) => {
      const { edits } = buildTrackRedactBatchEdits(p, [{ track: trackById(p0.tracks.find((t) => t.scene.id === scene.id)!.mediaRef.id), s0: asTrack(lo + s0), s1: asTrack(lo + s0 + 1) }]);
      return { p: applyEdits(p, edits), rows: manualEntriesForEdits(p, edits, { op: "redact" }) };
    };
    const a = silence(p0, 2), b = silence(a.p, 6);
    expect(textOf(b.p).length).toBe(textOf(p0).length + 4);
    // one silence, then two in one clip
    for (const [p, rows] of [[a.p, a.rows], [b.p, [...a.rows, ...b.rows]]] as const) {
      expect(textOf(cliUndo(p, [...rows]).project)).toEqual(textOf(p0));
      expect(textOf(await editorUndo(p, [...rows]))).toEqual(textOf(p0));
    }
  });
});

describe("merging two clips that play through", () => {
  const two = (a: Partial<AudioSegment>, b: Partial<AudioSegment>): Tau[] => [
    Object.assign(makeTau({ text: "one ", mediaRefId: "r", offset: asRef(0), duration: 2 }), { id: "a" }),
    Object.assign(makeTau({ text: "two\n", mediaRefId: "r", offset: asRef(2), duration: 2 }), { id: "b" }),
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
