/**
 * clip-piece.test.ts — what a piece of a clip keeps of the clip, op by op (lib/clip-piece.ts).
 *
 * A muted (struck, `isBlocked`) composition clip that is trimmed, cut or split stays muted: the
 * pieces used to come back audible, so a pause taken out of a struck clip made the struck words
 * play again. And undoing any of those edits gives the muted clip back exactly, on both undo
 * paths.
 *
 * A clip's effects stay on the piece that keeps the clip's id, the first, and on no other: two
 * effects with one id make Descript refuse every edit in the project (lib/effects.ts).
 *
 * Its `channels`, `ignoreAlignment` and fades go to the pieces as the app gives them
 * (test/clip-piece-fields.test.ts), whichever op cut it, and come back exactly on undo.
 */
import { describe, it, expect } from "vitest";
import { storedBreaks, shared, comps, cliUndo, editorUndo } from "./exact-fixtures.js";
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { findDuplicateEffectIds } from "../lib/effects.js";
import { tauCompStarts } from "../lib/coordinate-clock.js";
import { buildCompCutBatchEdits, buildCompRangeDeleteEdits, buildCompTrimEdit, buildFillerCutEdit, buildTrackInsertSilenceEdit, buildTrackRestoreEdit } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { planCompEdits, applyCompEditPlan } from "../lib/comp-edits.js";
import { trimEditsToStoreEdits } from "../lib/audio/trim-silence-edits.js";
import { speedEditsToStoreEdits } from "../lib/audio/speed-silence-edits.js";
import { tauOverhangRule } from "../lib/lint/rules/tau-overhang.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const COMP = storedBreaks().p0.compositions[0].composition.name!;
const compTaus = (p: ResolvedProject): Tau[] => p.compositions[0].taus;

/** The fixture with one clip of the composition changed by `change`: the longest one that has
 *  room before it in the recording to be trimmed outward. */
const withClip = (key: string, change: (t: Tau) => void) =>
  shared(
    key,
    () => {
      const doc = structuredClone(storedBreaks().p0.doc);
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
const OPS: { name: string; pieces: number; edits: (c: Clip) => Edit[] }[] = [
  { name: "trim in", pieces: 1, edits: ({ p0, id, hi }) => buildCompTrimEdit(p0, { op: "trim", comp: COMP, tauId: id, edge: "end", toSrcTime: asRef(hi - 1) }) },
  { name: "trim out", pieces: 1, edits: ({ p0, id, lo }) => buildCompTrimEdit(p0, { op: "trim", comp: COMP, tauId: id, edge: "start", toSrcTime: asRef(lo - 0.4) }) },
  { name: "cut", pieces: 2, edits: ({ p0, id, lo }) => buildFillerCutEdit(p0, { op: "cut", comp: COMP, tauId: id, s0: asRef(lo + 1), s1: asRef(lo + 1.5) }) },
  { name: "batch cut", pieces: 3, edits: ({ p0, tau, lo }) => buildCompCutBatchEdits(p0, COMP, [{ s0: lo + 1, s1: lo + 1.5 }, { s0: lo + 2, s1: lo + 2.5 }], tau.audioSegment!.mediaRefId).edits },
  {
    name: "range delete",
    pieces: 2,
    edits: ({ p0, index }) => {
      const at = tauCompStarts(compTaus(p0))[index];
      return buildCompRangeDeleteEdits(p0, { comp: COMP, t0: asComp(at + 1), t1: asComp(at + 1.5) });
    },
  },
  { name: "silence trim", pieces: 2, edits: ({ p0, index, lo, hi }) => trimEditsToStoreEdits([{ type: "split", tauIndex: index, keeps: [{ offset: asRef(lo), duration: 1 }, { offset: asRef(lo + 1.5), duration: hi - lo - 1.5 }] }], compTaus(p0)) },
  { name: "silence shrink", pieces: 1, edits: ({ p0, index, lo, hi }) => trimEditsToStoreEdits([{ type: "shrink", tauIndex: index, newOffset: asRef(lo), newDuration: hi - lo - 1 }], compTaus(p0)) },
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

  it.each(OPS)("$name", ({ pieces, edits }) => {
    const c = muted();
    expect(piecesAfter(c, edits(c)).map((t) => t.isBlocked)).toEqual(Array(pieces).fill(true));
  });

  it("silence speed-up", () => {
    const c = muted();
    const segments = [{ offset: c.lo, duration: 1, speed: 1 }, { offset: c.lo + 1, duration: 1, speed: 3 }];
    expect(piecesAfter(c, speedEditsToStoreEdits([{ tauIndex: c.index, segments }], compTaus(c.p0))).map((t) => t.isBlocked)).toEqual([true, true]);
  });

  it("edit-comp set", () => {
    const c = muted();
    const plan = planCompEdits(c.p0, COMP, [{ op: "set", idx: c.index, pieces: [[c.lo, c.lo + 1], [c.lo + 2, c.lo + 3]] }]);
    expect(compTaus(applyCompEditPlan(c.p0, plan).project).slice(c.index, c.index + 2).map((t) => t.isBlocked)).toEqual([true, true]);
  });

  it("the tau-overhang fix", () => {
    const c = muted();
    const data = { tauId: c.id, compName: COMP, offset: c.lo, oldDuration: c.hi - c.lo, newDuration: c.hi - c.lo - 0.01, textSnippet: "" };
    const edits = tauOverhangRule.fix!(c.p0, [{ rule: "tau-overhang", severity: "warn", message: "", location: "", fixable: false, data }]);
    expect(edits.flatMap((e) => (e.type === "replaceTau" ? e.newTaus : [])).map((t) => t.isBlocked)).toEqual([true]);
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

  it.each(OPS)("$name", ({ pieces, edits }) => {
    const c = dressed();
    const after = piecesAfter(c, edits(c));
    expect(after.map((t) => [t.ignoreAlignment, t.audioSegment!.channels])).toEqual(Array(pieces).fill([true, "audio"]));
    // each fade once: in on the first piece, out on the last
    const has = (k: string) => after.map((t) => k in (t.audioSegment!.audioFades ?? {}) && k.replace("Shape", "Duration") in (t.audioSegment!.videoFades ?? {}));
    expect(has("fadeInShape")).toEqual(after.map((_, i) => i === 0));
    expect(has("fadeOutShape")).toEqual(after.map((_, i) => i === pieces - 1));
  });

  it.each(OPS)("$name, then undo: the composition exactly as it was", async ({ edits }) => {
    const c = dressed();
    await expectUndoExact(c, edits(c));
  });
});

describe("a clip's effects stay on the piece that keeps its id", () => {
  const FX = { id: "0f0f0f0f-0000-4000-8000-000000000003", type: "volume", keyframes: [], isDisabled: false };
  const withEffect = () => clipOf(withClip("clip-with-effect", (t) => (t.audioSegment!.effects = [FX])));
  const effects = (ts: Tau[]) => ts.map((t) => t.audioSegment!.effects);

  it.each(OPS)("$name", ({ pieces, edits }) => {
    const c = withEffect();
    expect(effects(piecesAfter(c, edits(c)))).toEqual(Array.from({ length: pieces }, (_, i) => (i === 0 ? [FX] : [])));
  });

  it("edit-comp set", () => {
    const c = withEffect();
    const plan = planCompEdits(c.p0, COMP, [{ op: "set", idx: c.index, pieces: [[c.lo, c.lo + 1], [c.lo + 2, c.lo + 3]] }]);
    expect(effects(compTaus(applyCompEditPlan(c.p0, plan).project).slice(c.index, c.index + 2))).toEqual([[FX], []]);
  });

  it.each(OPS)("$name, then undo: the composition exactly as it was", async ({ edits }) => {
    const c = withEffect();
    await expectUndoExact(c, edits(c));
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
    const doc = structuredClone(storedBreaks().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const i = taus.findIndex((t, k) => t.audioSegment?.mediaRefId && taus[k + 1]?.audioSegment && !taus[k + 1].audioSegment!.mediaRefId && taus[k + 1].audioSegment!.duration > 0.3);
    expect(i).toBeGreaterThanOrEqual(0);
    taus[i].audioSegment!.effects = [FX];
    const p0 = resolveProject(doc);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const s0 = tauCompStarts(track.scene.timeline.superTau.taus)[i + 1];
    const p1 = applyEdits(p0, buildTrackRestoreEdit(p0, { op: "restore", trackMediaRefId: track.mediaRef.id, s0: asSeq(s0), s1: asSeq(s0 + 0.2) }));
    const grown = p1.tracks.find((t) => t.scene.id === track.scene.id)!.scene.timeline.superTau.taus[i].audioSegment!;
    expect(grown.duration).toBeGreaterThan(taus[i].audioSegment!.duration);
    expect(grown.effects).toEqual([FX]);
  });

  // where the silence goes in the clip, and what the clip becomes ("" = the silence)
  it.each([
    { name: "inside it", at: (d: number) => d / 2, becomes: ["fx", "", "none"] },
    { name: "at its start", at: () => 0, becomes: ["", "fx"] },
    { name: "a hair before its end", at: (d: number) => d - 0.01, becomes: ["fx", ""] },
  ])("a silence inserted on a track, $name", ({ at, becomes }) => {
    const doc = structuredClone(storedBreaks().p0.doc);
    const taus = doc.sequenceScenes![0].timeline.superTau.taus;
    const i = taus.findIndex((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 2);
    taus[i].audioSegment!.effects = [FX];
    const p0 = resolveProject(doc);
    const track = p0.tracks.find((t) => t.scene.id === doc.sequenceScenes![0].id)!;
    const atSeq = asSeq(tauCompStarts(track.scene.timeline.superTau.taus)[i] + at(taus[i].audioSegment!.duration));
    const p1 = applyEdits(p0, [buildTrackInsertSilenceEdit(p0, { trackMediaRefId: track.mediaRef.id, atSeq, duration: 0.5 })]);
    const after = p1.tracks.find((t) => t.scene.id === track.scene.id)!.scene.timeline.superTau.taus.slice(i, i + becomes.length);
    expect(after.map((t) => (t.audioSegment!.mediaRefId ? (t.audioSegment!.effects?.length ? "fx" : "none") : ""))).toEqual(becomes);
    expect(findDuplicateEffectIds(p1.doc)).toEqual([]);
  });
});
