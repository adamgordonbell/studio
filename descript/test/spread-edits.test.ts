/**
 * spread-edits.test.ts — the spread (de-overlap) operation on the ep120 fixture.
 *
 * Two real 5-minute tracks (kate + adam) with genuine crosstalk. The test finds
 * an overlap from the per-track words, spreads it, and asserts the properties
 * that define the operation:
 *   - both track scenes grow by the same D and stay equal length
 *   - the sequence's cached duration grows by D
 *   - comp clips after the insertion renumbered by +D; the containing clip
 *     stretched by +D
 *   - the doc passes deep validation (no text/alignment drift) — i.e. the
 *     standard cascade rolled the length change up through alignment,
 *     alignmentSource, transcript, and comp text
 *   - the de-overlapped words appear SEQUENTIALLY in the rebuilt comp text
 *     (the resurfacing property: overlapped words the merger dropped come back)
 */

import { describe, it, expect } from "vitest";
import { join } from "path";
import { spreadEditsFromPlan, computeSpreadEdits, computeSpreadRevertEdits, findSpreadSpacers, phraseEdgeAnchor, minimalShift, PHRASE_GAP, TURN_GAP } from "../lib/spread-edits";
import type { Edit, TauSpec } from "../lib/store/types";
import { STRETCH_EPS } from "../lib/store/apply-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import { trackMeta } from "../lib/audio/resolve-energy";
import { trackSlots } from "../lib/coordinate-clock";
import type { ResolvedProject, Tau } from "../lib/types";
import { asTrack as T, asSeq, asRef } from "../lib/clock-types";
import { resolveProject } from "../lib/doc-helpers";
import { FIXTURES } from "./edit-table-fixtures";
import { backupWithComp } from "./fixture-docs";

/** ORACLE: the pre-2026-10-23 spread form, one replaceTau per touched clip. It is what the
 *  single stretchCompReferences edit replaced; the equivalence test below pins that both
 *  land on the same document. Lives here so nothing in lib can call it. */
function stretchCompReferencesPerClipEdits(
  project: ResolvedProject,
  seqIds: Set<string>,
  at: number,
  delta: number,
): Edit[] {
  const edits: Edit[] = [];
  for (const comp of project.compositions) {
    for (const tau of comp.taus) {
      const a = tau.audioSegment;
      if (!a?.mediaRefId || !seqIds.has(a.mediaRefId) || a.offset == null || a.duration == null) continue;
      const spec: TauSpec = {
        mediaRefId: a.mediaRefId,
        offset: a.offset,
        duration: a.duration,
        gain: a.gain,
        speed: a.speed,
        suppressAutoMerge: a.suppressAutoMerge,
        effects: a.effects,
        isBlocked: tau.isBlocked,
      };
      if (a.offset >= at - STRETCH_EPS) edits.push({ type: "replaceTau", tauId: tau.id, newTaus: [{ ...spec, offset: asRef(a.offset + delta) }] });
      else if (a.offset + a.duration > at + STRETCH_EPS) edits.push({ type: "replaceTau", tauId: tau.id, newTaus: [{ ...spec, duration: a.duration + delta }] });
    }
  }
  return edits;
}


const COMP_NAME = "test-spread-comp";

// The ep120 fixture ships no labelings, and these integration tests are ABOUT the
// formattedWords fallback (`speakerCtx`). Point at a directory that doesn't exist so the
// fallback is deterministically what runs. Without it the planner reads the DEVELOPER'S
// live `.labels/`, whose contents depend on whichever episode was last tiled — ep123's
// 2h23m `adam` labeling was quietly standing in for ep120's 5-minute `adam` track, and
// the mismatch only surfaced once phraseEdgeAnchor started refusing label holes instead
// of guessing past them.
export const NO_LABELS = join(__dirname, "fixtures/120/no-labels");

async function loadWithComposition(): Promise<ResolvedProject> {
  return backupWithComp("120/120-sequence-small.debackup", COMP_NAME);
}

function sceneLength(project: ResolvedProject, name: string): number {
  for (const [idx, t] of project.tracks.entries()) {
    const meta = trackMeta(project, t, idx);
    if (meta?.name !== name) continue;
    let end = 0;
    for (const slot of trackSlots(t.scene.timeline.superTau.taus)) {
      end = slot.kind === "audio" ? Math.max(end, slot.seg.outStart + (slot.seg.srcEnd - slot.seg.srcStart) / slot.seg.speed) : Math.max(end, slot.outEnd);
    }
    return end;
  }
  throw new Error(`no track ${name}`);
}

/** Find a genuine overlap from the two tracks' words (sequence clock — the
 *  fixture's scenes are identity, so raw == sequence here). */
function findOverlap(project: ResolvedProject): { s0: number; s1: number; names: string[] } {
  const words = project.tracks
    .map((t, idx) => {
      const meta = trackMeta(project, t, idx)!;
      return { name: meta.name, words: meta.words };
    })
    .filter(Boolean);
  const [a, b] = words;
  for (const wa of a.words) {
    for (const wb of b.words) {
      const lo = Math.max(wa.t, wb.t);
      const hi = Math.min(wa.e, wb.e);
      if (hi - lo > 0.2) return { s0: lo, s1: hi, names: [a.name, b.name] };
    }
  }
  throw new Error("no overlap in fixture");
}

describe("phraseEdgeAnchor", () => {
  const W = (t: number, e: number) => ({ t: T(t), e: T(e) });
  // phrase: [1,1.4][1.45,1.9][1.95,2.3]  gap  [3.0,3.4]
  const words = [W(1, 1.4), W(1.45, 1.9), W(1.95, 2.3), W(3.0, 3.4)];
  it("walks forward through contiguous words to the phrase end", () => {
    const p = phraseEdgeAnchor(words, [], T(1.5), T(1.8), 1); // overlap on the middle word
    expect(p).toBeGreaterThan(2.3); // past the LAST contiguous word, into the gap
    expect(p).toBeLessThan(3.0);
  });
  it("walks backward to the phrase start", () => {
    const p = phraseEdgeAnchor(words, [], T(1.95), T(2.2), -1);
    expect(p).toBeLessThan(1.0); // whole phrase is contiguous — before its first word
    expect(p).toBeGreaterThan(0.5);
  });
  it("no word in the span, but a labelled voiced island: the island anchors the phrase", () => {
    // voiced bursts the transcript has no word for, running into the words that follow
    const islands = [W(0.2, 0.5), W(0.6, 0.95)];
    const start = phraseEdgeAnchor(words, islands, T(0.25), T(0.45), -1);
    expect(start).toBeLessThan(0.2); // before the first burst, in the silence outside it
    const end = phraseEdgeAnchor(words.slice(0, 3), islands, T(0.25), T(0.45), 1);
    expect(end).toBeGreaterThan(2.3); // bursts and words are one voiced run: past its last word
  });
  it("no word and no island in the span is still refused", () => {
    expect(() => phraseEdgeAnchor(words, [W(5, 5.2)], T(2.5), T(2.8), -1)).toThrow(/no word anchor/);
  });
  it("the gap ends where the track stops playing, so the cut is in silence that is heard", () => {
    const said = [W(1, 2), W(4, 5)];
    const end = (...unplayed: ReturnType<typeof W>[]) => phraseEdgeAnchor(said, [], T(1.5), T(1.8), 1, false, unplayed);
    const start = (...unplayed: ReturnType<typeof W>[]) => phraseEdgeAnchor(said, [], T(4.2), T(4.5), -1, false, unplayed);
    expect(end(W(2.02, 3.9))).toBeCloseTo(2.01, 6);
    expect(start(W(2.02, 3.98))).toBeCloseTo(3.99, 6);
    expect([end(W(0.2, 0.4), W(3.5, 3.9)), start(W(2.1, 2.3), W(6, 7))]).toEqual([end(), start()]); // far off, or behind
  });
  it("a real gap stops the walk", () => {
    const p = phraseEdgeAnchor(words, [], T(3.05), T(3.3), -1);
    expect(p).toBeGreaterThan(2.3); // stops at the [2.3, 3.0] silence
    expect(p).toBeLessThan(3.0);
  });
  it("gap under PHRASE_GAP does not stop the walk", () => {
    expect(0.05).toBeLessThan(PHRASE_GAP);
  });

  // A noise island (breath / voiced orphan the transcript missed) sits in the edge gap.
  // The cut must expand OUTWARD past it into true silence, never split it.
  it("dir=+1: places the cut AFTER a noise island trailing the phrase", () => {
    // adam-shaped: word ends 2.3, orphan island [2.55,2.65], next word far at 6.0
    const p = phraseEdgeAnchor(words.slice(0, 3), [W(2.55, 2.65)], T(1.5), T(1.8), 1);
    expect(p).toBeGreaterThan(2.65); // past the island end, in real silence
    expect(p).toBeLessThanOrEqual(2.65 + 0.2 + 1e-6); // within TRAIL of the island edge
  });
  it("dir=-1: places the cut BEFORE a noise island leading the phrase", () => {
    // don-shaped: orphan island [0.6,0.7] just before the phrase's first word at 1.0
    const p = phraseEdgeAnchor(words, [W(0.6, 0.7)], T(1.95), T(2.2), -1);
    expect(p).toBeLessThan(0.6); // before the island start, in real silence
    expect(p).toBeGreaterThanOrEqual(0.6 - 0.2 - 1e-6); // within TRAIL of the island edge
  });
  it("ignores a noise island that isn't in the edge gap", () => {
    // island far past the next word — must not drag the cut across the word boundary
    const p = phraseEdgeAnchor(words, [W(5.0, 5.1)], T(1.5), T(1.8), 1);
    expect(p).toBeGreaterThan(2.3);
    expect(p).toBeLessThan(3.0); // still stops before the [3.0,3.4] word
  });

  // The edge gap can be a minute long (the speaker is just listening). A laugh far out in
  // it is its own event, not the phrase's tail: taking it moved ep122 insert points 17–43 s.
  it("dir=+1: ignores an island far out in a long edge gap", () => {
    const p = phraseEdgeAnchor(words.slice(0, 3), [W(40.0, 40.6)], T(1.5), T(1.8), 1);
    expect(p).toBeGreaterThan(2.3);
    expect(p).toBeLessThanOrEqual(2.3 + 0.2 + 1e-6); // stays in the near silence after the phrase
  });
  it("dir=-1: ignores an island far back in a long edge gap", () => {
    const far = [W(60, 60.4), W(60.45, 60.9)];
    const p = phraseEdgeAnchor(far, [W(20.0, 20.5)], T(60.1), T(60.3), -1);
    expect(p).toBeLessThan(60);
    expect(p).toBeGreaterThanOrEqual(60 - 0.2 - 1e-6);
  });
  it("chains islands that each sit close to the one before", () => {
    // word ends 2.3; islands at +0.25 s, then +0.3 s after that one: both are the tail
    const p = phraseEdgeAnchor(words.slice(0, 3), [W(2.95, 3.1), W(2.55, 2.65)], T(1.5), T(1.8), 1);
    expect(p).toBeGreaterThan(3.1);
    expect(p).toBeLessThanOrEqual(3.1 + 0.2 + 1e-6);
  });

  // REFUSES rather than guessing when there's no word to anchor on. It used to return
  // the span edge ± 20ms; on ep123's truncated labeling that put the cut flush against
  // the end of "letters" and de-overlapped nothing. Both directions, both
  // shapes of hole: no words at all, and words that stop short of the span.
  describe("refuses without a word anchor", () => {
    it("throws on an empty word list (dir=+1)", () => {
      expect(() => phraseEdgeAnchor([], [], T(1.5), T(1.8), 1)).toThrow(/no word anchor/);
    });
    it("throws on an empty word list (dir=-1)", () => {
      expect(() => phraseEdgeAnchor([], [], T(1.5), T(1.8), -1)).toThrow(/no word anchor/);
    });
    it("throws when the labeling stops before the span (the truncation case)", () => {
      // words end at 3.4; the crosstalk sits at 1728s — exactly ep123's shape
      expect(() => phraseEdgeAnchor(words, [], T(1728.579), T(1728.593), 1)).toThrow(/no word anchor/);
      expect(() => phraseEdgeAnchor(words, [], T(1728.579), T(1728.593), -1)).toThrow(/no word anchor/);
    });
    it("does NOT throw — or move — when a word does overlap the span", () => {
      // the guard must be confined to the empty-overlap path: phraseEdgeAnchor prices
      // every crosstalk/tight-seam row, so any shift here would re-price the board.
      expect(phraseEdgeAnchor(words, [], T(1.5), T(1.8), 1)).toBeCloseTo(2.3 + 0.2, 10); // phrase end + TRAIL
      expect(phraseEdgeAnchor(words, [], T(1.95), T(2.2), -1)).toBeCloseTo(1.0 - 0.2, 10); // phrase start − TRAIL
    });
  });
});

describe("minimalShift", () => {
  const W = (s0: number, s1: number) => ({ s0, s1 });
  const g = 0.1;
  it("slots the moved phrase into a big-enough silence of the staying speaker", () => {
    // staying: [1,2]  (1.5s silence)  [3.5,4] — moving: one 0.8s word at [1.8,2.6]
    // sliding past [1,2] lands it in the silence: d = (2 + g) - 1.8 = 0.3
    const d = minimalShift([W(1, 2), W(3.5, 4)], [W(1.8, 2.6)], 0.2, g, 10);
    expect(d).toBeCloseTo(0.3, 5);
    // ...and the slotted word [2.1, 2.9] clears [3.5,4] by ≥ g on the far side too
    expect(3.5 - (2.6 + d)).toBeGreaterThanOrEqual(g);
  });
  it("skips a silence too small for the moved phrase", () => {
    // staying: [1,2] [2.5,3] — the 0.5s hole can't fit the 0.8s word + gaps:
    // clearing [1,2] (d=0.3) lands inside [2.5,3]'s forbidden zone → push past it
    const d = minimalShift([W(1, 2), W(2.5, 3)], [W(1.8, 2.6)], 0.2, g, 10);
    expect(d).toBeCloseTo(3 + g - 1.8, 5); // past the second word's end
  });
  it("floors at the flagged overlap + gap even with no word info (label hole)", () => {
    expect(minimalShift([], [], 0.26, g, 10)).toBeCloseTo(0.36, 5);
  });
  it("never exceeds the whole-phrase ceiling", () => {
    const d = minimalShift([W(0, 5)], [W(0, 5)], 5, g, 2.4);
    expect(d).toBeCloseTo(2.4, 5);
  });
  it("floors at the TRUE overlap, not a wide graze span (the tight-seam fix)", () => {
    // Two isolated edge words that merely graze: staying [1,2], incoming [2.05,3].
    // A tight-seam row reports a WIDE span (word start → word end, so the phrase-edge
    // anchors find both words) but a ~0 real overlap. Passing the wide span as `overlap`
    // (the old bug) inflates the floor to ~2s; passing the true overlap keeps it minimal.
    const wide = minimalShift([W(1, 2)], [W(2.05, 3)], 1.95, g, 10); // overlap = wide span (bug)
    const tight = minimalShift([W(1, 2)], [W(2.05, 3)], 0, g, 10); // overlap = true collision (0)
    expect(tight).toBeLessThan(wide);
    expect(tight).toBeCloseTo(g, 5); // just the clearance — no inflation into a full de-overlap
  });
});

describe("spread: ep120 integration", () => {
  it("de-overlaps, keeps tracks in sync, and survives deep validation", async () => {
    const project = await loadWithComposition();
    const { s0, s1, names } = findOverlap(project);
    const [first, second] = names;

    const lenBefore = names.map((n) => sceneLength(project, n));
    expect(lenBefore[0]).toBeCloseTo(lenBefore[1], 2); // fixture starts in sync

    const seq = project.sequences[0];
    const seqDurBefore = seq.mediaRef.audio!.duration;

    const comp = () => project.compositions.find((c) => c.composition.name === COMP_NAME)!;
    const tausBefore = comp().taus.filter((t: Tau) => t.audioSegment?.mediaRefId);
    const offsetsBefore = new Map(tausBefore.map((t: Tau) => [t.id, t.audioSegment!.offset]));

    const alignCountBefore = seq.mediaRef.voiceover!.metadata!.alignment!.length;
    const compTextBefore = comp().taus.map((t: Tau) => t.text?.string ?? "").join("").length;

    const { edits, stats } = computeSpreadEdits(project, { first, second, s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS });
    const d = stats.plan.d;
    expect(d).toBeGreaterThan(0);
    expect(stats.plan.pFirst).toBeGreaterThan(stats.plan.pSecond);
    // minimal-shift planning: never more than the whole-phrase ceiling
    expect(d).toBeLessThanOrEqual(stats.plan.pFirst - stats.plan.pSecond + TURN_GAP + 1e-6);

    const updated = applyEdits(project, edits);

    // 1. both scenes grew by D and stay equal
    const lenAfter = names.map((n) => sceneLength(updated, n));
    expect(lenAfter[0]).toBeCloseTo(lenBefore[0] + d, 2);
    expect(lenAfter[1]).toBeCloseTo(lenBefore[1] + d, 2);

    // 2. sequence cached duration grew by D
    const seqAfter = updated.sequences[0];
    expect(seqAfter.mediaRef.audio!.duration).toBeCloseTo(seqDurBefore + d, 3);

    // 3. comp renumber: clips at/after pFirst moved +D; span containing pFirst stretched
    const compAfter = updated.compositions.find((c) => c.composition.name === COMP_NAME)!;
    for (const t of compAfter.taus) {
      const a = t.audioSegment;
      if (!a?.mediaRefId) continue;
      const before = offsetsBefore.get(t.id);
      if (before == null) continue;
      if (before >= stats.plan.pFirst) expect(a.offset).toBeCloseTo(before + d, 3);
      else expect(a.offset).toBeCloseTo(before, 3);
    }
    expect(stats.compClipsShifted + stats.compClipsStretched).toBeGreaterThan(0);

    // 4. no drift — the cascade rolled the length change all the way up
    const { errors } = validateDocumentDeep(updated.doc);
    const drift = errors.filter((e: string) => e.includes("text/alignment drift"));
    expect(drift, `drift:\n${drift.join("\n")}`).toEqual([]);

    // 5. RESURFACING: overlapped words the merger had dropped come back once
    // de-overlapped — the combined alignment gains words, and the comp text
    // (re-derived by the cascade) grows with them. (On this fixture: kate's
    // "now" under adam's "Yeah" reappears — "…doing this now. Yeah. Okay…")
    const combinedWords = seqAfter.mediaRef.voiceover!.metadata!.alignment!;
    expect(combinedWords.length).toBeGreaterThan(alignCountBefore);
    const compTextAfter = compAfter.taus.map((t: Tau) => t.text?.string ?? "").join("").length;
    expect(compTextAfter).toBeGreaterThan(compTextBefore);
    const win = combinedWords.filter(
      (w) => w.startTime > stats.plan.pSecond - 1 && w.endTime < stats.plan.pFirst + d + 1 + 0.5,
    );
    for (let i = 0; i + 1 < win.length; i++) {
      expect(win[i + 1].startTime).toBeGreaterThanOrEqual(win[i].startTime - 1e-6); // sorted, sane
    }
  }, 120_000);
});

// ─── single-edit stretch ≡ per-clip replaceTaus ──────────────────────────────

/** The per-clip form of every stretchCompReferences edit in `edits`, computed against
 *  `project` (the clips it renumbers are comp clips, which the batch's track inserts
 *  don't touch, so the pre-batch project is the right reference for both). */
function perClip(project: ResolvedProject, edits: Edit[]): Edit[] {
  return edits.flatMap((e) =>
    e.type === "stretchCompReferences" ? stretchCompReferencesPerClipEdits(project, new Set(e.sequenceMediaRefIds), e.at, e.delta) : [e],
  );
}
const canon = (v: unknown): string => JSON.stringify(v, Object.keys(v as object).sort());
function compShape(project: ResolvedProject) {
  return project.compositions.map((c) => ({
    name: c.composition.name,
    taus: c.composition.timeline.superTau.taus.map((t: Tau) => ({
      id: t.id,
      seg: t.audioSegment ? canon(t.audioSegment) : null,
      words: (t.text?.string ?? "").trimEnd(),
      trailing: (t.text?.string ?? "").match(/\s*$/)![0],
      attrs: JSON.stringify(t.text?.attributes ?? []),
      blocked: !!t.isBlocked,
    })),
  }));
}

describe("spread: stretchCompReferences (one edit) ≡ per-clip replaceTaus", () => {
  it("forward spread and its revert land on the same clips, ids, words and attributes — and the one-edit form keeps each clip's own paragraph break", async () => {
    const project = await loadWithComposition();
    const { s0, s1, names } = findOverlap(project);
    const [first, second] = names;
    const { edits, stats } = computeSpreadEdits(project, { first, second, s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS });
    const stretch = edits.filter((e) => e.type === "stretchCompReferences");
    expect(stretch).toHaveLength(1);
    const old = perClip(project, edits);
    expect(old.length).toBeGreaterThan(edits.length); // it really was one replaceTau per clip

    const viaNew = applyEdits(project, edits);
    const viaOld = applyEdits(project, old);
    const a = compShape(viaOld), b = compShape(viaNew), base = compShape(project);
    for (let ci = 0; ci < a.length; ci++) {
      expect(b[ci].taus.length).toBe(a[ci].taus.length);
      for (let i = 0; i < a[ci].taus.length; i++) {
        const x = a[ci].taus[i], y = b[ci].taus[i];
        // Everything but the trailing whitespace is identical — same clip, same segment, same words.
        expect({ ...y, trailing: "" }).toEqual({ ...x, trailing: "" });
        // The per-clip form re-made each clip through makeTau + an interim carve, and the rebuild
        // took its paragraph break from that interim text — so a spread could turn "\n" into " "
        // on clips it merely renumbered. The one-edit form leaves the clip object alone, so where
        // the words did not change, the break is the clip's own.
        const before = base[ci].taus.find((t) => t.id === y.id);
        if (before && before.words === y.words) expect(y.trailing).toBe(before.trailing);
      }
    }

    // Revert (negative delta) through the same two forms.
    const spacerIds = findSpreadSpacers(viaNew, stats.plan)!;
    const rec = { first, second, pFirst: stats.plan.pFirst, pSecond: stats.plan.pSecond, d: stats.plan.d, spacerIds };
    const rev = computeSpreadRevertEdits(viaNew, rec);
    expect("edits" in rev).toBe(true);
    const revEdits = (rev as { edits: Edit[] }).edits;
    const backNew = compShape(applyEdits(viaNew, revEdits));
    const backOld = compShape(applyEdits(viaNew, perClip(viaNew, revEdits)));
    for (let ci = 0; ci < backNew.length; ci++) {
      for (let i = 0; i < backNew[ci].taus.length; i++) {
        expect({ ...backNew[ci].taus[i], trailing: "" }).toEqual({ ...backOld[ci].taus[i], trailing: "" });
      }
    }
    // And the revert lands back on the original clip geometry.
    for (let ci = 0; ci < backNew.length; ci++) {
      expect(backNew[ci].taus.map((t) => [t.id, t.seg])).toEqual(base[ci].taus.map((t) => [t.id, t.seg]));
    }
  });

  it("applies in place: offsets at/after the point move, a span containing it stretches, everything else is untouched", async () => {
    const fresh = await loadWithComposition();
    const seqId = fresh.sequences[0].mediaRef.id;
    // The fixture comp is one clip — split it in three so there are clips on both sides of the point.
    const only = fresh.compositions.find((c) => c.composition.name === COMP_NAME)!.taus.find((t: Tau) => t.audioSegment?.mediaRefId === seqId)!;
    const { offset: o, duration: d } = only.audioSegment!;
    const project = applyEdits(fresh, [{ type: "replaceTau", tauId: only.id, newTaus: [
      { mediaRefId: seqId, offset: o, duration: d / 3 },
      { mediaRefId: seqId, offset: asRef(o + d / 3), duration: d / 3 },
      { mediaRefId: seqId, offset: asRef(o + (2 * d) / 3), duration: d - (2 * d) / 3 },
    ] }]);
    const comp = project.compositions.find((c) => c.composition.name === COMP_NAME)!;
    const clips = comp.taus.filter((t: Tau) => t.audioSegment?.mediaRefId === seqId);
    expect(clips.length).toBe(3);
    const pivotClip = clips[Math.floor(clips.length / 2)];
    const at = pivotClip.audioSegment!.offset + pivotClip.audioSegment!.duration / 2;
    const before = new Map(comp.taus.map((t: Tau) => [t.id, { seg: structuredClone(t.audioSegment), text: t.text.string, attrs: JSON.stringify(t.text.attributes) }]));
    const out = applyEdits(project, [{ type: "stretchCompReferences", sequenceMediaRefIds: [seqId], at: asSeq(at), delta: 1.5 }]);
    const after = out.compositions.find((c) => c.composition.name === COMP_NAME)!;
    for (const t of after.taus) {
      const b = before.get(t.id)!;
      expect(t.text.string).toBe(b.text);
      expect(JSON.stringify(t.text.attributes)).toBe(b.attrs);
      const a = t.audioSegment!;
      if (!b.seg?.mediaRefId || b.seg.mediaRefId !== seqId) { expect(canon(a)).toBe(canon(b.seg)); continue; }
      if (b.seg.offset >= at) expect(a.offset).toBeCloseTo(b.seg.offset + 1.5, 9);
      else if (b.seg.offset + b.seg.duration > at) { expect(a.offset).toBe(b.seg.offset); expect(a.duration).toBeCloseTo(b.seg.duration + 1.5, 9); }
      else expect(canon(a)).toBe(canon(b.seg));
    }
  });
});

it("a spread between two of three speakers is refused: the third would no longer be in step", () => {
  const project = resolveProject(FIXTURES.plain());
  const [first, second] = [...project.voiceMap.byId.values()];
  const plan = { first, second, pFirst: asSeq(5), pSecond: asSeq(4.5), d: 1 };
  expect(spreadEditsFromPlan(project, plan)).toHaveProperty("edits");
  const [seq] = project.sequences;
  seq.tracks.push({ ...seq.tracks[0], scene: { ...seq.tracks[0].scene, id: "third", name: "producer" } });
  expect(spreadEditsFromPlan(project, plan)).toEqual({ reason: expect.stringContaining('"producer" would no longer be in step') });
});
