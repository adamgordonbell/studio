/**
 * undo-comp-silence-exact.test.ts — the composition `silence` op (trim silences out of a
 * composition's clips, to a fixpoint) then undo, on the fixture whose stored sequence text is
 * not what a full rebuild would write (stored-breaks-fixture.ts). The op's own planner
 * (computeTrimSilenceEdits through trimSilenceToFixpoint, rows per pass as cli/edit-project.ts
 * records them) on a synthetic level: the sequence loud over its words, quiet between them.
 * After apply then undo every composition is as it was (clips with ids, spans, durations to
 * the bit, text and fields), and the tracks and the stored sequence text are untouched.
 *
 * Twice: on the fixture as it is, and on a fabricated version whose clip endings are not the
 * sequence's separators (`endingsUnlikeSequence`). Descript's own clips end their text with a
 * line break wherever they end, where the sequence runs on with a space; and a clip that ends
 * in a long pause with a breath in it, just before the next clip's first word, is trimmed short
 * of the breath, leaving the breath and the pad before it as a piece with no words. (The trim
 * once left such a piece wherever the back pad crossed into the clip before; it now keeps a pad
 * on the clip it adjoins (lib/audio/trim-silence.ts placeCut), so the breath is what makes the
 * piece here.) On the plain fixture neither happens, and
 * the undo once came back with the sequence's space before the clip's break ("I know. \n" for
 * "I know.\n") or a second break from the wordless piece: 99 of 202 rejoined clips on a live
 * trial.
 */
import { isBlank } from "../lib/text-of-clip.js";
import { asRef } from "../lib/clock-types.js";
import { describe, it, expect, vi } from "vitest";
import { tick } from "./tick.js";
import { EPISODES } from "./ui-edit-slice.js";
import { comps, trackClips, editorUndo, cliUndo } from "./exact-fixtures.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { ResolvedProject } from "../lib/types.js";
import type { ManualEntry } from "../lib/fst/resolved.js";

let ENERGY = new Map<string, { rms: Float64Array; hz: number }>();
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => ENERGY,
}));
const { computeTrimSilenceEdits } = await import("../lib/audio/compute-trim-edits.js");
const { trimSilenceToFixpoint } = await import("../lib/audio/trim-fixpoint.js");
const { manualEntriesForEdits } = await import("../lib/fst/record-edit.js");
const { undoRows } = await import("../lib/fst/undo-rows.js");
const { checkTiming, describeTiming } = await import("../lib/fst/timing-check.js");

const HZ = 100;
const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);

/** The sequence's level on its own clock: loud over its words (and over any `breaths`, sound
 *  with no word), quiet between. */
function energyFor(p: ResolvedProject, breaths: [number, number][] = []) {
  const seq = p.sequences[0];
  const ws = seq.formattedWords;
  const end = ws[ws.length - 1].endTime + 5;
  const rms = new Float64Array(Math.ceil(end * HZ)).fill(0.0001);
  for (const w of [...ws.map((w) => [w.startTime, w.endTime]), ...breaths]) for (let i = Math.round(w[0] * HZ); i < Math.round(w[1] * HZ); i++) rms[i] = 0.3;
  return new Map([[seq.mediaRef.id, { rms, hz: HZ }]]);
}

describe.each(EPISODES)("on %s", (_, on) => {
  /** Breaths endingsUnlikeSequence put in its first halves' closing pauses (sequence clock). */
  const BREATHS: [number, number][] = [];

  const clipCount = (p: ResolvedProject) => p.compositions[0].taus.length;

  /**
   * The fixture with clip endings unlike the sequence's. Each clip of the first composition that
   * holds a pause of over a second between two words is split in two at the second word, the
   * first half's text ending in a line break where the sequence has a space: the shape of an app
   * clip that ends in a pause, followed by a clip that starts on its first word. A breath (sound,
   * no word) sits 0.25–0.35 s before each split, so the trim stops short of it and leaves the
   * first half's tail as a piece with no words.
   */
  function endingsUnlikeSequence(): ResolvedProject {
    const { p0 } = on.storedBreaks();
    const comp = p0.compositions[0];
    const seq = p0.sequences[0].formattedWords;
    const edits: Parameters<typeof applyEdits>[1] = [];
    const firstHalves: string[] = [];
    for (const t of comp.composition.timeline.superTau.taus) {
      const a = t.audioSegment;
      if (!a?.mediaRefId) continue;
      const ws = seq.filter((w) => w.startTime >= a.offset && w.endTime <= a.offset + a.duration);
      const k = ws.findIndex((w, i) => i > 0 && i < ws.length - 1 && w.startTime - ws[i - 1].endTime > 1.0 && ws[i - 1].trailing === " ");
      if (k < 0) continue;
      const at = ws[k].startTime - 0.01;
      BREATHS.push([at - 0.35, at - 0.25]);
      edits.push({
        type: "replaceTau",
        tauId: t.id,
        newTaus: [
          { mediaRefId: a.mediaRefId, offset: a.offset, duration: at - a.offset, speed: a.speed ?? 1, gain: a.gain ?? 1, suppressAutoMerge: true },
          { mediaRefId: a.mediaRefId, offset: asRef(at), duration: a.offset + a.duration - at, speed: a.speed ?? 1, gain: a.gain ?? 1, suppressAutoMerge: true },
        ],
      });
      firstHalves.push(t.id);
    }
    expect(firstHalves.length).toBeGreaterThan(1);
    const split = applyEdits(p0, edits, { share: true });
    const doc = structuredClone(split.doc);
    const name = comp.composition.name;
    const taus = doc.compositions!.find((c) => c.name === name)!.timeline!.superTau!.taus!;
    for (const id of firstHalves) {
      const t = taus.find((x) => x.id === id)!;
      expect(t.text.string).toMatch(/ $/);
      t.text.string = t.text.string.replace(/ $/, "\n");
    }
    return resolveProject(doc);
  }

  type Measured = { p0: ResolvedProject; p1: ResolvedProject; cli: ResolvedProject; editor: ResolvedProject; rows: ManualEntry[] };
  const measured = new Map<string, Measured>();
  async function applyAndUndo(fixture: () => ResolvedProject): Promise<Measured> {
    const hit = measured.get(fixture.name);
    if (hit) return hit;
    const p0 = fixture();
    ENERGY = energyFor(p0, fixture === endingsUnlikeSequence ? BREATHS : []);
    const name = p0.compositions[0].composition.name!;
    const rows: ManualEntry[] = [];
    const { project: p1, passes } = await trimSilenceToFixpoint(p0, {
      plan: (p) => computeTrimSilenceEdits(p, { compositionName: name, fetchAudio: async () => "" }),
      apply: (p, edits) => applyEdits(p, edits, { share: true }),
      onPass: (pre, edits) => rows.push(...manualEntriesForEdits(pre, edits, { op: "silence", comp: name })),
    });
    expect(passes).toBeGreaterThan(0);
    expect(comps(p1)).not.toEqual(comps(p0));
    await tick();

    const r = cliUndo(p1, rows);
    const editor = await editorUndo(p1, rows);
    const old = rows.map((x) => ({ ...x, applied: x.applied?.map(({ clip: _c, ...l }) => l) }));
    const flush = undoRows(p1, old, { live: new Set(rows.map((x) => x.id)), log: old }).project;
    // what the undo alone would leave (rows recorded without the clip): the trimmed clips in pieces
    expect(clipCount(flush)).toBeGreaterThan(clipCount(p0));
    const m = { p0, p1, cli: r.project, editor, rows };
    measured.set(fixture.name, m);
    return m;
  }

  const plain = (): ResolvedProject => on.storedBreaks().p0;

  /** The clips the trim left a piece with no words in (a blank text), on the fabricated fixture. */
  const wordlessPieces = (p: ResolvedProject) => p.compositions[0].composition.timeline.superTau.taus.filter((t) => t.audioSegment?.mediaRefId && isBlank(t.text.string)).length;

  // the whole episode takes the second, which has everything the first has and the two endings besides
  for (const [label, fixture] of ([["the fixture", plain], ["clip endings unlike the sequence's", endingsUnlikeSequence]] as const).slice(on.whole ? 1 : 0)) describe(`composition silence trim then undo: ${label}`, () => {
    it("while applied, no track word moves", async () => {
      const { p0, p1, rows } = await applyAndUndo(fixture);
      const t = checkTiming(p0, p1, { rows });
      expect(t.violations, describeTiming(t)).toEqual([]);
    }, 180_000);

    it("the tracks and the sequence text are untouched, the composition text comes back", async () => {
      const { p0, cli } = await applyAndUndo(fixture);
      expect(trackClips(cli)).toStrictEqual(trackClips(p0));
      expect(seqText(cli)).toBe(seqText(p0));
      expect(cli.compositions.map((c) => words(c.formattedWords))).toStrictEqual(p0.compositions.map((c) => words(c.formattedWords)));
    }, 180_000);

    it("the command line's undo: every composition exactly as it was", async () => {
      const { p0, cli } = await applyAndUndo(fixture);
      expect(comps(cli)).toStrictEqual(comps(p0));
    }, 180_000);

    it("the editor's undo: the same", async () => {
      const { p0, editor } = await applyAndUndo(fixture);
      expect(comps(editor)).toStrictEqual(comps(p0));
    }, 180_000);
  });

  it("the fabricated fixture has what the plain one lacks: clips whose text ends unlike the sequence, trimmed to a piece with no words", async () => {
    const { p0, p1 } = await applyAndUndo(endingsUnlikeSequence);
    expect(wordlessPieces(p1)).toBeGreaterThan(wordlessPieces(p0));
  }, 180_000);
});
