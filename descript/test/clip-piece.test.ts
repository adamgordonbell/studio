/**
 * clip-piece.test.ts — what a piece of a clip keeps of the clip, op by op (lib/clip-piece.ts).
 *
 * A muted (struck, `isBlocked`) composition clip that is trimmed, cut or split stays muted: the
 * pieces used to come back audible, so a pause taken out of a struck clip made the struck words
 * play again. And undoing any of those edits gives the muted clip back exactly, on both undo
 * paths.
 *
 * A clip's effects go to every piece, the volume curve cropped to the piece's span, each piece's
 * under ids of its own: two effects with one id make Descript refuse every edit in the project
 * (lib/effects.ts). Undoing gives the clip its own effects back, one id and the whole curve.
 *
 * Its `channels`, `ignoreAlignment` and fades go to the pieces as the app gives them
 * (test/clip-piece-fields.test.ts), whichever op cut it, and come back exactly on undo.
 *
 * The ops, one by one, run on the slice in every tier: it has the composition's clips and all of
 * their words. The exact tier adds one clip with everything on it, cut in three, on the whole episode.
 */
import { describe, it, expect } from "vitest";
import { shared, comps, cliUndo, editorUndo, storedBreaks } from "./exact-fixtures.js";
import { sliceStoredBreaks, WHOLE } from "./ui-edit-slice.js";
import { asComp, asRef, asSeq, plus } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { findDuplicateEffectIds } from "../lib/effects.js";
import { tauCompStarts, trackTauStarts } from "../lib/coordinate-clock.js";
import { buildCompCutBatchEdits, buildCompRangeDeleteEdits, buildCompTrimEdit, buildFillerCutEdit, buildTrackRestoreEdit } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { planCompEdits, applyCompEditPlan } from "../lib/comp-edits.js";
import { trimEditsToStoreEdits } from "../lib/audio/trim-silence-edits.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { spreadEditsFromPlan } from "../lib/spread-edits.js";
import { speedEditsToStoreEdits } from "../lib/audio/speed-silence-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { Effect, ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const COMP = sliceStoredBreaks().p0.compositions[0].composition.name!;
const compTaus = (p: ResolvedProject): Tau[] => p.compositions[0].taus;

/** The fixture with one clip of the composition changed by `change`: the longest one that has
 *  room before it in the recording to be trimmed outward. */
const withClip = (key: string, change: (t: Tau) => void, episode = sliceStoredBreaks) =>
  shared(
    key,
    () => {
      const doc = structuredClone(episode().p0.doc);
      const taus = doc.compositions!.find((c) => c.name === COMP)!.timeline.superTau.taus;
      const roomy = taus.filter((t, i) => {
        const a = t.audioSegment;
        const p = taus[i - 1]?.audioSegment;
        return a?.mediaRefId && p?.mediaRefId === a.mediaRefId && a.offset - (p.offset + p.duration) > 0.5;
      });
      const clip = roomy.sort((x, y) => y.audioSegment!.duration - x.audioSegment!.duration)[0];
      change(clip);
      return { p0: resolveProject(doc), id: clip.id };
    },
    (x) => [x.p0.doc],
  );

interface Clip { p0: ResolvedProject; id: string; tau: Tau; index: number; lo: number; hi: number }
function clipOf({ p0, id }: { p0: ResolvedProject; id: string }): Clip {
  const taus = compTaus(p0);
  const index = taus.findIndex((t) => t.id === id);
  const a = taus[index].audioSegment!;
  return { p0, id, tau: taus[index], index, lo: a.offset, hi: a.offset + a.duration };
}

/** Every op that rewrites one composition clip as pieces of it, and how many pieces it leaves. */
const OPS: { name: string; pieces: number; edits: (c: Clip) => Edit[]; cutsEdge?: true }[] = [
  { name: "trim in", pieces: 1, edits: ({ p0, id, hi }) => buildCompTrimEdit(p0, { op: "trim", comp: COMP, tauId: id, edge: "end", toSrcTime: asRef(hi - 1) }) },
  { name: "trim out", pieces: 1, edits: ({ p0, id, lo }) => buildCompTrimEdit(p0, { op: "trim", comp: COMP, tauId: id, edge: "start", toSrcTime: asRef(lo - 0.4) }) },
  { name: "cut", pieces: 2, edits: ({ p0, id, lo }) => buildFillerCutEdit(p0, { op: "cut", comp: COMP, tauId: id, s0: asRef(lo + 1), s1: asRef(lo + 1.5) }) },
  { name: "batch cut", pieces: 3, edits: ({ p0, tau, lo }) => buildCompCutBatchEdits(p0, COMP, [{ s0: asRef(lo + 1), s1: asRef(lo + 1.5) }, { s0: asRef(lo + 2), s1: asRef(lo + 2.5) }], tau.audioSegment!.mediaRefId).edits },
  {
    name: "range delete",
    pieces: 2,
    edits: ({ p0, index }) => {
      const at = tauCompStarts(compTaus(p0))[index];
      return buildCompRangeDeleteEdits(p0, { comp: COMP, t0: asComp(at + 1), t1: asComp(at + 1.5) });
    },
  },
  { name: "silence trim", pieces: 2, edits: ({ p0, index, lo, hi }) => trimEditsToStoreEdits([{ type: "split", tauIndex: index, keeps: [{ offset: asRef(lo), duration: 1 }, { offset: asRef(lo + 1.5), duration: hi - lo - 1.5 }] }], compTaus(p0)) },
  { name: "cut to its end", pieces: 1, cutsEdge: true, edits: ({ p0, id, hi }) => buildFillerCutEdit(p0, { op: "cut", comp: COMP, tauId: id, s0: asRef(hi - 1), s1: asRef(hi) }) },
  { name: "silence shrink", pieces: 1, cutsEdge: true, edits: ({ p0, index, lo, hi }) => trimEditsToStoreEdits([{ type: "shrink", tauIndex: index, newOffset: asRef(lo), newDuration: hi - lo - 1 }], compTaus(p0)) },
];

/** The clip's pieces after `edits`. */
function piecesAfter(c: Clip, edits: Edit[]): Tau[] {
  const after = compTaus(applyEdits(c.p0, edits));
  const n = after.length - compTaus(c.p0).length + 1;
  return after.slice(c.index, c.index + n);
}

/** `edits` applied, recorded as history rows, and undone both ways. */
async function expectUndoExact(c: Clip, edits: Edit[]) {
  const rows = manualEntriesForEdits(c.p0, edits, { op: "manual", comp: COMP });
  const p1 = applyEdits(c.p0, edits, { share: true });
  expect(comps(p1)).not.toEqual(comps(c.p0));
  expect(comps(cliUndo(p1, rows).project)).toStrictEqual(comps(c.p0));
  expect(comps(await editorUndo(p1, rows))).toStrictEqual(comps(c.p0));
}

describe("a piece of a muted clip keeps the clip's own text", () => {
  it.each([false, true])("muted: %s", (isBlocked) => {
    const c = clipOf(withClip(`own-text-${isBlocked}`, (t) => {
      t.isBlocked = isBlocked;
      t.text.string = t.text.string.trimEnd().replace(/ /g, ", ") + "\n"; // punctuation the sequence does not have
    }));
    const edits = buildFillerCutEdit(c.p0, { op: "cut", comp: COMP, tauId: c.id, s0: asRef(c.lo + 1), s1: asRef(c.lo + 1.5) });
    for (const p of piecesAfter(c, edits)) expect(p.text.string.trim().split(" ").slice(0, -1).filter((w) => !/,$/.test(w))).toEqual([]);
  });
});

describe("a piece of a muted clip is muted", () => {
  const muted = () => clipOf(withClip("muted-clip", (t) => (t.isBlocked = true)));

  // no stretch of composition time is inside a struck clip, so a range cannot take a piece of one
  it.each(OPS.filter((o) => o.name !== "range delete"))("$name", ({ pieces, edits }) => {
    const c = muted();
    expect(piecesAfter(c, edits(c)).map((t) => t.isBlocked)).toEqual(Array(pieces).fill(true));
  });

  it("silence speed-up", () => {
    const c = muted();
    const segments = [{ offset: asRef(c.lo), duration: 1, speed: 1 }, { offset: asRef(c.lo + 1), duration: 1, speed: 3 }];
    expect(piecesAfter(c, speedEditsToStoreEdits([{ tauIndex: c.index, segments }], compTaus(c.p0))).map((t) => t.isBlocked)).toEqual([true, true]);
  });

  it("edit-comp set", () => {
    const c = muted();
    const plan = planCompEdits(c.p0, COMP, [{ op: "set", clip: c.index, pieces: [[asRef(c.lo), asRef(c.lo + 1)], [asRef(c.lo + 2), asRef(c.lo + 3)]] }], { byIndex: true });
    expect(compTaus(applyCompEditPlan(c.p0, plan).project).slice(c.index, c.index + 2).map((t) => t.isBlocked)).toEqual([true, true]);
  });

  it.each(OPS)("$name, then undo: the composition exactly as it was", async ({ edits }) => {
    const c = muted();
    await expectUndoExact(c, edits(c));
  });
});

describe("a piece keeps the clip's `channels`, `ignoreAlignment` and fades", () => {
  const FADES = { fadeInDuration: 0.4, fadeInShape: 1, fadeOutDuration: 0.3, fadeOutShape: 2 };
  const VIDEO = { fadeInDuration: 1, headTransitionEffect: { id: "head" }, fadeOutDuration: 1, tailTransitionEffect: { id: "tail" } };
  const dressed = () =>
    clipOf(withClip("dressed-clip", (t) => {
      t.ignoreAlignment = true;
      Object.assign(t.audioSegment!, { channels: "audio", audioFades: FADES, videoFades: VIDEO });
    }));

  it.each(OPS)("$name", ({ pieces, edits, cutsEdge }) => {
    const c = dressed();
    const after = piecesAfter(c, edits(c));
    expect(after.map((t) => [t.ignoreAlignment, t.audioSegment!.channels])).toEqual(Array(pieces).fill([true, "audio"]));
    // each fade once: in on the first piece, out on the last, unless the clip's end was cut off
    const has = (k: string) => after.map((t) => k in (t.audioSegment!.audioFades ?? {}) && k.replace("Shape", "Duration") in (t.audioSegment!.videoFades ?? {}));
    expect(has("fadeInShape")).toEqual(after.map((_, i) => i === 0));
    expect(has("fadeOutShape")).toEqual(after.map((_, i) => !cutsEdge && i === pieces - 1));
  });

  it.each(OPS)("$name, then undo: the composition exactly as it was, and redone the same", async ({ edits }) => {
    const c = dressed();
    await expectUndoExact(c, edits(c));
    const p1 = applyEdits(c.p0, edits(c), { share: true });
    const undone = cliUndo(p1, manualEntriesForEdits(c.p0, edits(c), { op: "manual", comp: COMP }));
    const look = (p: ResolvedProject) => compTaus(p).map((t) => [t.id, t.text.string, t.audioSegment]);
    expect(look(cliUndo(undone.project, undone.entries).project)).toEqual(look(p1));
  });

  it("a cut at its start and one inside, the first undone alone: the fade is back at the start", () => {
    const c = dressed();
    const cutAt = (p: ResolvedProject, s0: number, s1: number) => {
      const edits = buildFillerCutEdit(p, { op: "cut", comp: COMP, s0: asRef(c.lo + s0), s1: asRef(c.lo + s1), refId: c.tau.audioSegment!.mediaRefId });
      return { p: applyEdits(p, edits, { share: true }), rows: manualEntriesForEdits(p, edits, { op: "cut", comp: COMP }) };
    };
    const a = cutAt(c.p0, 0, 0.5);
    expect(compTaus(a.p)[c.index].audioSegment!.audioFades).toEqual({ fadeOutDuration: 0.3, fadeOutShape: 2 });
    const b = cutAt(a.p, 2, 2.5);
    const log = [...a.rows, ...b.rows];
    const half = undoRows(b.p, a.rows, { live: new Set(a.rows.map((x) => x.id)), log }).project;
    const [first, last] = compTaus(half).slice(c.index, c.index + 2).map((t) => t.audioSegment!.audioFades);
    expect([first, last]).toEqual([{ fadeInDuration: 0.4, fadeInShape: 1 }, { fadeOutDuration: 0.3, fadeOutShape: 2 }]);
  });
});

describe("a clip's effects go to every piece, the volume curve cropped to its span", () => {
  const ID = "0f0f0f0f-0000-4000-8000-000000000003";
  type Curve = { offset: number; value: number }[];
  /** A volume curve on the recording's clock: 1 until 0.5 s into the clip, down to 0 at 2.5 s, up
   *  to 0.8 a second before its end. */
  const fx = (a: { offset: number; duration: number }) =>
    ({ id: ID, type: "volume", keyframes: [{ offset: a.offset + 0.5, value: 1 }, { offset: a.offset + 2.5, value: 0 }, { offset: a.offset + a.duration - 1, value: 0.8 }], isDisabled: false }) as unknown as Effect;
  const withEffect = () => clipOf(withClip("clip-with-effect", (t) => (t.audioSegment!.effects = [fx(t.audioSegment!)])));
  const curve = (t: Tau) => (t.audioSegment!.effects![0] as unknown as { keyframes: Curve }).keyframes;
  /** What a volume curve plays at `t`. */
  const at = (ks: Curve, t: number) => {
    const i = ks.findIndex((k) => k.offset >= t);
    if (i < 0) return ks[ks.length - 1].value;
    if (i === 0 || ks[i].offset === t) return ks[i].value;
    const [a, b] = [ks[i - 1], ks[i]];
    return a.value + ((t - a.offset) / (b.offset - a.offset)) * (b.value - a.value);
  };
  /** Every piece has the clip's one effect, ids all different, the first the clip's own, no
   *  keyframe outside the piece, and plays the volume the clip played there. */
  const expectCropped = (c: Clip, pieces: Tau[]) => {
    const ids = pieces.map((t) => t.audioSegment!.effects!.map((e) => e.id));
    expect(ids.map((x) => x.length)).toEqual(pieces.map(() => 1));
    expect(ids[0]).toEqual([ID]);
    expect(new Set(ids.flat()).size).toBe(pieces.length);
    for (const t of pieces) {
      const { offset, duration } = t.audioSegment!;
      for (const k of curve(t)) {
        expect(k.offset).toBeGreaterThan(offset - 1e-6);
        expect(k.offset).toBeLessThan(offset + duration + 1e-6);
      }
      for (let i = 0; i <= 20; i++) expect(at(curve(t), offset + (i / 20) * duration)).toBeCloseTo(at(curve(c.tau), offset + (i / 20) * duration), 6);
    }
  };

  it.each(OPS)("$name", ({ pieces, edits }) => {
    const c = withEffect();
    const after = piecesAfter(c, edits(c));
    expect(after.length).toBe(pieces);
    expectCropped(c, after);
    expect(findDuplicateEffectIds(applyEdits(c.p0, edits(c)).doc)).toEqual([]);
  });

  it("edit-comp set", () => {
    const c = withEffect();
    const plan = planCompEdits(c.p0, COMP, [{ op: "set", clip: c.index, pieces: [[asRef(c.lo), asRef(c.lo + 1)], [asRef(c.lo + 2), asRef(c.lo + 3)]] }], { byIndex: true });
    expectCropped(c, compTaus(applyCompEditPlan(c.p0, plan).project).slice(c.index, c.index + 2));
  });

  it.each(OPS)("$name, then undo: the composition exactly as it was", async ({ edits }) => {
    const c = withEffect();
    await expectUndoExact(c, edits(c));
  });

  it.each(["newest first", "oldest first"])("two cuts in it, undone one at a time, %s: the volume right at each step", async (order) => {
    const c = withEffect();
    const cutAt = (p: ResolvedProject, s: number) => {
      const edits = buildFillerCutEdit(p, { op: "cut", comp: COMP, s0: asRef(c.lo + s), s1: asRef(c.lo + s + 0.4), refId: c.tau.audioSegment!.mediaRefId });
      return { p: applyEdits(p, edits, { share: true }), rows: manualEntriesForEdits(p, edits, { op: "cut", comp: COMP }) };
    };
    const a = cutAt(c.p0, 1);
    const b = cutAt(a.p, 2);
    const [first, second] = order === "newest first" ? [b, a] : [a, b];
    const log = [...a.rows, ...b.rows];
    const steps = {
      cli: (p: ResolvedProject, r: typeof log) => undoRows(p, r, { live: new Set(r.map((x) => x.id)), log }).project,
      editor: (p: ResolvedProject, r: typeof log) => {
        const plan = computeEditorRevert(p, r[0], log);
        if (!plan.ok) throw new Error(plan.reason);
        return applyEdits(p, plan.edits, { share: true });
      },
    };
    for (const step of Object.values(steps)) {
      const half = step(b.p, first.rows);
      expect(findDuplicateEffectIds(half.doc)).toEqual([]);
      const n = compTaus(half).length - compTaus(c.p0).length + 1;
      expectCropped(c, compTaus(half).slice(c.index, c.index + n));
      const whole = step(half, second.rows);
      if (order === "newest first") expect(comps(whole)).toStrictEqual(comps(c.p0));
      // out of order, the second row's clip is a piece of the first's: the audio is whole, in two
      // clips that play through (any clip's, effects or not)
      else expectCropped(c, compTaus(whole).slice(c.index, c.index + 2));
    }
  });

  it("struck whole, undone and struck again", () => {
    const c = withEffect();
    const a = c.tau.audioSegment!;
    const strike: Edit[] = [{ type: "replaceTau", tauId: c.id, newTaus: [{ mediaRefId: a.mediaRefId, offset: a.offset, duration: a.duration, gain: a.gain, speed: a.speed, text: c.tau.text.string, isBlocked: true, effects: a.effects, suppressAutoMerge: true }] }];
    const struck = applyEdits(c.p0, strike, { share: true });
    const undo = cliUndo(struck, manualEntriesForEdits(c.p0, strike, { op: "apply-strikes", comp: COMP }));
    expect(comps(undo.project)).toStrictEqual(comps(c.p0));
    expect(comps(cliUndo(undo.project, undo.entries).project)).toStrictEqual(comps(struck));
  });

  it("a silenced span given back on a track", () => {
    const doc = structuredClone(sliceStoredBreaks().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const i = taus.findIndex((t, k) => t.audioSegment?.mediaRefId && taus[k + 1]?.audioSegment && !taus[k + 1].audioSegment!.mediaRefId && taus[k + 1].audioSegment!.duration > 0.3);
    expect(i).toBeGreaterThanOrEqual(0);
    const FX = fx(taus[i].audioSegment!);
    taus[i].audioSegment!.effects = [FX];
    const p0 = resolveProject(doc);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const s0 = trackTauStarts(track.scene.timeline.superTau.taus)[i + 1];
    const p1 = applyEdits(p0, buildTrackRestoreEdit(p0, { op: "restore", track: trackById(track.mediaRef.id), s0: asSeq(s0), s1: asSeq(s0 + 0.2) }));
    const grown = p1.tracks.find((t) => t.scene.id === track.scene.id)!.scene.timeline.superTau.taus[i].audioSegment!;
    expect(grown.duration).toBeGreaterThan(taus[i].audioSegment!.duration);
    expect(grown.effects).toEqual([FX]);
  });

  // A spread is what inserts silence on a track: the same time on both, the compositions' clips
  // moved with them and the sequence rebuilt. The insert on one track alone is no whole edit: it
  // leaves the compositions' text on the old times, which the app rejects.
  // Where the silence goes in the clip, and what the clip becomes ("" = the silence)
  it.each([
    { name: "inside it", at: (d: number) => d / 2, becomes: ["fx", "", "fx"] },
    { name: "at its start", at: () => 0, becomes: ["", "fx"] },
    { name: "a hair before its end", at: (d: number) => d - 0.01, becomes: ["fx", ""] },
  ])("a silence a spread inserts on a track, $name", ({ at, becomes }) => {
    const doc = structuredClone(sliceStoredBreaks().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const i = taus.findIndex((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 2);
    taus[i].audioSegment!.effects = [fx(taus[i].audioSegment!)];
    const p0 = resolveProject(doc);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const atSeq = plus(trackTauStarts(track.scene.timeline.superTau.taus)[i], at(taus[i].audioSegment!.duration));
    const [second, first] = [track, p0.tracks.find((t) => t !== track)!].map((t) => trackMeta(p0, t, p0.tracks.indexOf(t))!.name);
    const spread = spreadEditsFromPlan(p0, { first, second, pFirst: atSeq, pSecond: atSeq, d: 0.5 });
    if ("reason" in spread) throw new Error(spread.reason);
    const p1 = applyEdits(p0, spread.edits);
    const after = p1.tracks.find((t) => t.scene.id === track.scene.id)!.scene.timeline.superTau.taus.slice(i, i + becomes.length);
    expect(after.map((t) => (t.audioSegment!.mediaRefId ? (t.audioSegment!.effects?.length ? "fx" : "none") : ""))).toEqual(becomes);
    expect(findDuplicateEffectIds(p1.doc)).toEqual([]);
  });
});

describe.runIf(WHOLE)("on the whole episode [needs the exact tier]", () => {
  it("a muted clip with fades, channels and a volume curve, cut in three: every piece keeps its part, and both undos and the redo are exact", async () => {
    const id = "0f0f0f0f-0000-4000-8000-000000000005";
    const c = clipOf(withClip("whole", (t) => {
      const a = t.audioSegment!;
      t.isBlocked = t.ignoreAlignment = true;
      Object.assign(a, { channels: "audio", audioFades: { fadeInDuration: 0.4, fadeOutDuration: 0.3 } });
      a.effects = [{ id, type: "volume", keyframes: [{ offset: a.offset + 0.5, value: 1 }, { offset: a.offset + a.duration - 1, value: 0.8 }], isDisabled: false }] as unknown as Effect[];
    }, storedBreaks));
    const op = OPS.find((o) => o.name === "batch cut")!;
    const edits = op.edits(c);
    const pieces = piecesAfter(c, edits);
    expect(pieces.map((t) => [t.isBlocked, t.ignoreAlignment, t.audioSegment!.channels, t.audioSegment!.audioFades])).toEqual([
      [true, true, "audio", { fadeInDuration: 0.4 }],
      [true, true, "audio", undefined],
      [true, true, "audio", { fadeOutDuration: 0.3 }],
    ]);
    expect(new Set(pieces.map((t) => t.audioSegment!.effects![0].id)).size).toBe(3);
    await expectUndoExact(c, edits);
    const p1 = applyEdits(c.p0, edits, { share: true });
    const undone = cliUndo(p1, manualEntriesForEdits(c.p0, edits, { op: "manual", comp: COMP }));
    const look = (p: ResolvedProject) => compTaus(p).map((t) => [t.id, t.text.string, t.isBlocked, t.audioSegment]);
    expect(look(cliUndo(undone.project, undone.entries).project)).toEqual(look(p1));
  });
});
