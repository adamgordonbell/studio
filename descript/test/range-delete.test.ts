/**
 * range-delete.test.ts — the marquee-selection ops on the ep120 fixture.
 *
 * buildCompRangeDeleteEdits: a comp-time selection deletes exactly its length
 * from the composition — an interior selection splits one clip into two, a
 * boundary-spanning selection trims both neighbours, a covering selection
 * removes the clip — and the doc deep-validates after the apply (the cascade
 * re-carved text/alignment).
 *
 * buildTrackRedactRangeEdits: a sequence-time selection silences one track
 * across clip boundaries and existing silences without changing any length.
 */

import { asComp, asSeq } from "../lib/clock-types";
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { buildCompRangeDeleteEdits, buildRemoveTausEdits, buildTrackRedactRangeEdits, buildTrackRedactEdit, buildAbsorbSliverEdits, MIN_TRIM_DUR } from "../lib/fst/edits";
import { applyEdits, beginAnchorBatch } from "../lib/store/apply-edits";
import { computeResolveSliverEdits } from "../lib/resolve-slivers-edits";
import { serializeDoc } from "../lib/hash-doc";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import type { ResolvedProject } from "../lib/types";
import { trackLabel } from "../lib/labels";

const COMP_NAME = "test-range-comp";

async function loadWithComposition(): Promise<ResolvedProject> {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const project = resolveProject(doc);
  const { edits } = computeCreateCompositionEdits(project, { compositionName: COMP_NAME });
  return applyEdits(project, edits);
}

/** Kept comp clips with their cumulative OUT positions. */
function compClips(project: ResolvedProject) {
  const rc = project.compositions.find((c) => c.composition.name === COMP_NAME)!;
  const out: { tauId: string; out0: number; out1: number; src0: number; src1: number }[] = [];
  let pos = 0;
  for (const t of rc.composition.timeline.superTau.taus) {
    const a = t.audioSegment;
    const rendered = (a?.duration ?? 0) / (a?.speed || 1);
    if (a?.mediaRefId && a.offset != null && a.duration != null) {
      out.push({ tauId: t.id, out0: pos, out1: pos + rendered, src0: a.offset, src1: a.offset + a.duration });
    }
    pos += rendered;
  }
  return { clips: out, total: pos };
}

function assertNoDrift(project: ResolvedProject): void {
  const drift = validateDocumentDeep(project.doc).errors.filter((e: string) => e.includes("text/alignment drift"));
  expect(drift, `drift:\n${drift.join("\n")}`).toEqual([]);
}

let base: ResolvedProject;
beforeAll(async () => {
  base = await loadWithComposition();
}, 120_000);

describe("buildCompRangeDeleteEdits", () => {
  it("interior selection splits one clip into two and shortens the comp by the span", () => {
    const { clips, total } = compClips(base);
    const c = clips.find((k) => k.out1 - k.out0 > 3)!;
    const t0 = c.out0 + 1.0;
    const t1 = c.out0 + 2.2;
    const edits = buildCompRangeDeleteEdits(base, { comp: COMP_NAME, t0: asComp(t0), t1: asComp(t1) });
    const rt = edits.filter((e) => e.type === "replaceTau");
    expect(rt).toHaveLength(1);
    expect((rt[0] as { newTaus: unknown[] }).newTaus).toHaveLength(2); // one clip → two

    const after = applyEdits(base, edits);
    expect(compClips(after).total).toBeCloseTo(total - (t1 - t0), 2);
    expect(compClips(after).clips.length).toBe(clips.length + 1);
    assertNoDrift(after);
  }, 60_000);

  it("selection across a clip boundary trims both neighbours", () => {
    // make a boundary mid-fixture first (an interior delete), then span it
    const { clips } = compClips(base);
    const c = clips.find((k) => k.out1 - k.out0 > 3)!;
    const mid = applyEdits(base, buildCompRangeDeleteEdits(base, { comp: COMP_NAME, t0: asComp(c.out0 + 1.0), t1: asComp(c.out0 + 1.5) }));
    const midClips = compClips(mid);
    // the split produced two clips meeting at out-time c.out0+1.0
    const bnd = midClips.clips.find((k) => Math.abs(k.out1 - (c.out0 + 1.0)) < 1e-3)!;
    const t0 = bnd.out1 - 0.3;
    const t1 = bnd.out1 + 0.3;
    const edits = buildCompRangeDeleteEdits(mid, { comp: COMP_NAME, t0: asComp(t0), t1: asComp(t1) });
    expect(edits.filter((e) => e.type === "replaceTau")).toHaveLength(2); // both sides trimmed

    const after = applyEdits(mid, edits);
    expect(compClips(after).total).toBeCloseTo(midClips.total - 0.6, 2);
    assertNoDrift(after);
  }, 60_000);

  it("selection covering a whole clip removes it", () => {
    const { clips, total } = compClips(base);
    const c = clips.find((k) => k.out1 - k.out0 > 3)!;
    // split out a small middle clip, then cover it entirely (pad past both edges)
    const mid = applyEdits(base, buildCompRangeDeleteEdits(base, { comp: COMP_NAME, t0: asComp(c.out0 + 1.0), t1: asComp(c.out0 + 1.2) }));
    const midClips = compClips(mid);
    const small = applyEdits(mid, buildCompRangeDeleteEdits(mid, { comp: COMP_NAME, t0: asComp(c.out0 + 2.0), t1: asComp(c.out0 + 2.2) }));
    const smallClips = compClips(small);
    const target = smallClips.clips.find((k) => Math.abs(k.out0 - (c.out0 + 1.0)) < 1e-3)!; // the piece between the two cuts
    const edits = buildCompRangeDeleteEdits(small, { comp: COMP_NAME, t0: asComp(target.out0 + 0.01), t1: asComp(target.out1 - 0.01) });
    // covering all but sub-MIN_TRIM_DUR slivers at both edges → the clip vanishes
    const rt = edits.find((e) => e.type === "replaceTau" && (e as { tauId: string }).tauId === target.tauId);
    expect(rt).toBeDefined();
    expect((rt as { newTaus: unknown[] }).newTaus).toHaveLength(0);
    const after = applyEdits(small, edits);
    expect(compClips(after).clips.length).toBe(smallClips.clips.length - 1);
    expect(compClips(after).total).toBeLessThan(midClips.total);
    expect(total).toBeGreaterThan(compClips(after).total);
    assertNoDrift(after);
  }, 60_000);

  it("throws when the selection covers nothing removable", () => {
    expect(() => buildCompRangeDeleteEdits(base, { comp: COMP_NAME, t0: asComp(1), t1: asComp(1 + MIN_TRIM_DUR / 4) })).toThrow(/covers no removable/);
    expect(() => buildCompRangeDeleteEdits(base, { comp: "nope", t0: asComp(0), t1: asComp(1) })).toThrow(/not found/);
  });
});

describe("buildTrackRedactRangeEdits", () => {
  it("silences across an existing silence without changing track length", () => {
    // pick the first track by its mediaRefId (identity scenes: sequence == source time)
    const trackId = base.tracks[0].mediaRef.id;
    const sceneLen = (p: ResolvedProject): number => {
      const tr = p.tracks.find((t) => t.mediaRef.id === trackId)!;
      let pos = 0;
      for (const t of tr.scene.timeline.superTau.taus) {
        const a = t.audioSegment;
        pos += (a?.duration ?? 0) / (a?.speed || 1);
      }
      return pos;
    };
    const len0 = sceneLen(base);

    // carve an existing silence at [10, 11]
    const withHole = applyEdits(base, buildTrackRedactEdit(base, { op: "redact", trackMediaRefId: trackId, s0: asSeq(10), s1: asSeq(11), seqCoord: true }));
    expect(sceneLen(withHole)).toBeCloseTo(len0, 3);

    // marquee [9.5, 11.5] — crosses the hole; only the audio on both sides gets spans
    const { edits, silenced } = buildTrackRedactRangeEdits(withHole, { trackMediaRefId: trackId, s0: asSeq(9.5), s1: asSeq(11.5) });
    expect(silenced).toBeCloseTo(1.0, 2); // 0.5s each side; the hole itself is already silent
    const after = applyEdits(withHole, edits);
    expect(sceneLen(after)).toBeCloseTo(len0, 3); // redact is length-preserving
    assertNoDrift(after);

    // the whole [9.5, 11.5] is now one silent stretch: a re-run finds no audio to silence
    expect(() => buildTrackRedactRangeEdits(after, { trackMediaRefId: trackId, s0: asSeq(9.6), s1: asSeq(11.4) })).toThrow(/overlaps no audio/);
  }, 60_000);

  it("throws on an unknown track", () => {
    expect(() => buildTrackRedactRangeEdits(base, { speaker: "nobody", s0: asSeq(0), s1: asSeq(1) })).toThrow(/track not found/);
  });
});

// ─── buildRemoveTausEdits (the sliver "Remove all" batch) ───────────────────
// Deleting whole clips BY ID, in one commit. Ids are the anchor precisely because a batch
// is assembled after the user has been removing rows one at a time, which invalidates every
// comp time in the list.
describe("buildRemoveTausEdits", () => {
  // The fixture comp is one passthrough clip; carve it into several so there is something
  // to delete selectively (two interior deletes → three clips).
  let multi: ResolvedProject;
  beforeAll(() => {
    const c = compClips(base).clips.find((k) => k.out1 - k.out0 > 12)!;
    let p = applyEdits(base, buildCompRangeDeleteEdits(base, { comp: COMP_NAME, t0: asComp(c.out0 + 2), t1: asComp(c.out0 + 3) }));
    p = applyEdits(p, buildCompRangeDeleteEdits(p, { comp: COMP_NAME, t0: asComp(c.out0 + 6), t1: asComp(c.out0 + 7) }));
    multi = p;
  });

  it("removes exactly the named clips and shortens the comp by their length", () => {
    const { clips, total } = compClips(multi);
    expect(clips.length).toBeGreaterThanOrEqual(3);
    const victims = [clips[0], clips[1]];
    const edits = buildRemoveTausEdits(multi, { op: "remove-taus", comp: COMP_NAME, tauIds: victims.map((c) => c.tauId) });
    const after = applyEdits(multi, edits);
    const now = compClips(after);
    for (const v of victims) expect(now.clips.map((c) => c.tauId)).not.toContain(v.tauId);
    expect(now.clips).toHaveLength(clips.length - 2);
    const removed = victims.reduce((n, c) => n + (c.out1 - c.out0), 0);
    expect(now.total).toBeCloseTo(total - removed, 3);
    assertNoDrift(after);
  });

  it("leaves no spacer — everything after slides down", () => {
    const { clips } = compClips(multi);
    const victim = clips[0], follower = clips[1];
    const after = applyEdits(multi, buildRemoveTausEdits(multi, { op: "remove-taus", comp: COMP_NAME, tauIds: [victim.tauId] }));
    const moved = compClips(after).clips.find((c) => c.tauId === follower.tauId)!;
    expect(moved.out0).toBeCloseTo(victim.out0, 3);
  });

  it("skips ids that are already gone rather than failing the batch", () => {
    // A supervised batch may include a row the user removed individually first; failing the
    // whole commit for one already-done row would be obstructive.
    const { clips } = compClips(multi);
    expect(buildRemoveTausEdits(multi, {
      op: "remove-taus", comp: COMP_NAME, tauIds: [clips[0].tauId, "no-such-tau-id"],
    })).toHaveLength(1);
  });

  it("de-duplicates repeated ids", () => {
    const { clips } = compClips(multi);
    expect(buildRemoveTausEdits(multi, {
      op: "remove-taus", comp: COMP_NAME, tauIds: [clips[0].tauId, clips[0].tauId],
    })).toHaveLength(1);
  });

  it("throws when nothing resolves — the request was stale wholesale", () => {
    expect(() => buildRemoveTausEdits(multi, { op: "remove-taus", comp: COMP_NAME, tauIds: ["a", "b"] }))
      .toThrow(/re-run lint/);
  });

  it("throws on an unknown composition", () => {
    expect(() => buildRemoveTausEdits(multi, { op: "remove-taus", comp: "nope", tauIds: ["a"] }))
      .toThrow(/not found/);
  });
});

/**
 * buildAbsorbSliverEdits — the length-PRESERVING sliver resolve.
 *
 * The whole promise of absorb is "same composition length": drop the residue clip and give
 * its duration back by growing a neighbour. If that arithmetic is ever off, the comp silently
 * changes length and the failure surfaces as drift against the transcript much later. So the
 * assertions here are about the SUM of the two edits, which is the thing neither half is
 * correct without.
 *
 * The silence gates are not exercised here — they are pure and live in test/absorb.test.ts.
 * This is the executor: given an offer, does it land.
 */
describe("buildAbsorbSliverEdits", () => {
  const require_absorb = (p: ResolvedProject, sliverTauId: string, tauId: string, toSrcTime: number) =>
    buildAbsorbSliverEdits(p, { op: "absorb", comp: COMP_NAME, sliverTauId, tauId, edge: "end", toSrcTime });

  /** Make a real sliver: cut a clip so a short wordless tail is left as its own tau. */
  function withSliver(project: ResolvedProject) {
    const { clips } = compClips(project);
    const c = clips.find((k) => k.out1 - k.out0 > 4)!;
    // Excise a span that stops 0.2s short of the clip's end — the remainder IS the sliver.
    const edits = buildCompRangeDeleteEdits(project, { comp: COMP_NAME, t0: asComp(c.out0 + 1.0), t1: asComp(c.out1 - 0.2) });
    const after = applyEdits(project, edits);
    const all = compClips(after).clips;
    const sliver = all.find((k) => Math.abs(k.out1 - k.out0 - 0.2) < 0.02)!;
    const prev = all[all.indexOf(sliver) - 1];
    return { project: after, sliver, prev, total: compClips(after).total };
  }

  it("keeps the composition exactly as long — the sliver's length moves into the neighbour", () => {
    const { project, sliver, prev, total } = withSliver(base);
    const gain = sliver.out1 - sliver.out0;
    const after = applyEdits(project, require_absorb(project, sliver.tauId, prev.tauId, prev.src1 + gain));
    expect(compClips(after).total).toBeCloseTo(total, 6);
    // one fewer clip: two seams became one
    expect(compClips(after).clips.length).toBe(compClips(project).clips.length - 1);
    assertNoDrift(after);
  }, 60_000);

  it("grows the neighbour by exactly the sliver, and the sliver is gone", () => {
    const { project, sliver, prev } = withSliver(base);
    const gain = sliver.out1 - sliver.out0;
    const after = applyEdits(project, require_absorb(project, sliver.tauId, prev.tauId, prev.src1 + gain));
    const clips = compClips(after).clips;
    expect(clips.some((k) => k.tauId === sliver.tauId)).toBe(false);
    const grown = clips.find((k) => k.tauId === prev.tauId)!;
    expect(grown.src1 - prev.src1).toBeCloseTo(gain, 6);
  }, 60_000);

  it("refuses a stale offer instead of trimming the wrong clip", () => {
    const { project, sliver, prev } = withSliver(base);
    expect(() => require_absorb(project, "tau-that-is-gone", prev.tauId, prev.src1 + 0.2)).toThrow(/no longer in/);
    expect(() => require_absorb(project, sliver.tauId, "neighbour-that-is-gone", prev.src1 + 0.2)).toThrow(/no longer in/);
  }, 60_000);

  it("bounds the growth at the sliver, because the trim is built while the sliver is still there", () => {
    // Worth being explicit about the geometry, because it is what the silence gates exist for:
    // the neighbour does NOT grow into the sliver's own audio. It grows into the material an
    // earlier edit excised between them, which is why "is that span silence" is a real question
    // and not a formality.
    //
    // The sliver is still the next same-ref clip at build time, so it is the bound. Asking for
    // an edge past it is refused rather than silently overlapping — which is why the trim is
    // built BEFORE the delete rather than after.
    const { project, sliver, prev } = withSliver(base);
    expect(sliver.src0).toBeGreaterThan(prev.src1); // a real source gap sits between them
    expect(() => require_absorb(project, sliver.tauId, prev.tauId, sliver.src0 + 0.05)).toThrow(/overlap/);
  }, 60_000);
});

/**
 * computeResolveSliverEdits — the batch, whose one novel risk is the LOOP.
 *
 * Two slivers can be adjacent, so the second one's neighbour may be the clip the first
 * absorb just grew. Planning every edit up front against the original geometry would put two
 * replaceTaus on the same tau, and the second would address a tau the first had replaced —
 * the failure buildCompCutBatchEdits documents for multi-band strikes. So the batch re-derives
 * after each accepted absorb, and what is asserted here is the property that proves it: N
 * absorbs in one pass leave the composition exactly as long as it started.
 */
describe("computeResolveSliverEdits", () => {
  /** Every span silent, on every ref — isolates the batch loop from the gates. */
  function allSilent(project: ResolvedProject): Record<string, { kind: string; start: number; end: number; w: string }[]> {
    const out: Record<string, { kind: string; start: number; end: number; w: string }[]> = {};
    const tile = [{ kind: "silence", w: "", start: 0, end: 1e9 }];
    for (const s of project.sequences) out[s.mediaRef.id] = tile;
    for (const t of project.tracks) out[t.mediaRef.id] = tile;
    return out;
  }

  /** Leave `n` slivers the RULE recognises, which is the only kind the batch will see.
   *
   *  "Trim a long clip down to a 0.2s tail" does not do it: the fixture's tails land mid-word,
   *  the re-carve gives the stub text, and tau-suspect-sliver correctly ignores it (wordless
   *  AND short is the conjunction the rule is built on). So each sliver is carved out of a
   *  real WORDLESS GAP in the alignment — two range deletes per gap, one on each side, leaving
   *  a 0.25s clip of pure pause standing alone between them. That is the shape micro-editing
   *  actually leaves behind.
   *
   *  Deletes are planned in SOURCE time and issued in COMP time, which is source minus
   *  everything already deleted to the left of it — hence the running `shift`. The fixture's
   *  composition starts as one passthrough tau at offset 0, so the two clocks start equal. */
  function withSlivers(project: ResolvedProject, n: number, width = 0.25) {
    const words = (project.sequences[0]?.alignment ?? [])
      .filter((w) => w.startTime != null && w.endTime != null)
      .sort((a, b) => a.startTime! - b.startTime!);
    const picked: { g0: number; g1: number }[] = [];
    for (let i = 1; i < words.length && picked.length < n; i++) {
      const g0 = words[i - 1].endTime!;
      const g1 = words[i].startTime!;
      if (g1 - g0 < 0.9) continue; // room for the sliver plus the span a neighbour grows into
      if (picked.length && g0 - picked[picked.length - 1].g1 < 8) continue; // keep the deletes apart
      picked.push({ g0, g1 });
    }
    let cur = project;
    let shift = 0;
    for (const g of picked) {
      // everything from just after the previous words up to the sliver
      const a0 = g.g0 + 0.1 - shift;
      const a1 = g.g1 - 0.35 - shift;
      cur = applyEdits(cur, buildCompRangeDeleteEdits(cur, { comp: COMP_NAME, t0: asComp(a0), t1: asComp(a1) }));
      shift += a1 - a0;
      // and the material after it, so the 0.25s of pause stands alone as its own clip
      const b0 = g.g1 - 0.35 + width - shift;
      const b1 = g.g1 + 0.4 - shift;
      cur = applyEdits(cur, buildCompRangeDeleteEdits(cur, { comp: COMP_NAME, t0: asComp(b0), t1: asComp(b1) }));
      shift += b1 - b0;
    }
    return cur;
  }

  it("absorbs every sliver in one pass and the comp length is unchanged", () => {
    const staged = withSlivers(base, 3);
    const before = compClips(staged);
    const { edits, stats } = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles: allSilent(staged) });
    expect(stats.absorbed).toBeGreaterThan(1); // the loop is actually exercised
    expect(stats.absorbed + stats.deleted + stats.kept + stats.listen).toBe(stats.slivers);

    const after = applyEdits(staged, edits);
    expect(compClips(after).total).toBeCloseTo(before.total, 6);
    expect(compClips(after).clips.length).toBe(before.clips.length - stats.absorbed);
    assertNoDrift(after);
  }, 120_000);

  it("writes no dismissal for a kept sliver the rule already files as a piece of a pause", () => {
    // Silence only over the sliver itself: no neighbour can grow into silence, so the plan keeps it.
    const staged = withSlivers(base, 1);
    const sliver = compClips(staged).clips.find((c) => c.src1 - c.src0 < 0.3)!;
    const tiles: Record<string, { kind: string; start: number; end: number; w: string }[]> = {};
    for (const s of staged.sequences) tiles[s.mediaRef.id] = [{ kind: "silence", w: "", start: sliver.src0 - 0.001, end: sliver.src1 + 0.001 }];
    const unjudged = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles });
    expect(unjudged.stats.kept).toBe(1);
    expect(unjudged.keeps).toHaveLength(1); // no labels for a verdict: dismissed, as before
    // labels that call every track silent here: in source order, no word in it — a pause piece
    const silent = [trackLabel({ kind: "silence", w: "", start: 0, end: 1e9 })];
    const judged = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles, labelsFor: () => silent });
    expect(judged.stats).toMatchObject({ kept: 1, pauses: 1 });
    expect(judged.keeps).toEqual([]);
  }, 120_000);

  it("plans the same edits whether words are paired after every scrap or only where read", () => {
    // The pass re-reads the project after each absorb. Pairing every word with its timing on
    // each of those was most of five minutes on a long episode; deferring it must change nothing.
    const staged = withSlivers(base, 4);
    const tiles = allSilent(staged);
    const lazy = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles });
    const eager = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles, eagerWords: true });
    expect(lazy.stats.absorbed).toBeGreaterThan(1);
    expect(lazy.edits).toEqual(eager.edits);
    expect(lazy.stats).toEqual(eager.stats);
  }, 120_000);

  it("plans the same edits and lands markers/cards the same with anchors saved once for the pass", () => {
    // The per-scrap applies skip the anchor save/re-place (applyEdits anchorsLater) and the
    // batch re-places once at the end. The risk is anchors, so put markers ON the slivers (the
    // clips the pass removes) and on both neighbours, and compare with the old per-scrap
    // anchor pass (the edit list) and with the one-call apply the callers save (the document).
    let staged = withSlivers(base, 4);
    const rc = staged.compositions.find((c) => c.composition.name === COMP_NAME)!;
    const taus = rc.composition.timeline.superTau.taus;
    const short = taus.flatMap((t, i) => ((t.audioSegment?.duration ?? 1) < 0.3 ? [i] : []));
    expect(short.length).toBeGreaterThan(1);
    const marked = [...new Set(short.flatMap((i) => [i - 1, i, i + 1]).filter((i) => i >= 0 && i < taus.length))];
    staged = applyEdits(staged, [{ type: "setMarkers", compositionId: rc.composition.id, markers: marked.map((i) => ({ tauId: taus[i].id, text: `## m${i}` })) }]);
    const tiles = allSilent(staged);

    const once = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles, settle: true });
    const each = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles, eagerAnchors: true });
    expect(once.stats.absorbed).toBeGreaterThan(1);
    expect(once.edits).toEqual(each.edits);
    expect(once.stats).toEqual(each.stats);

    const anchorsOf = (p: ResolvedProject) => {
      const tl = p.compositions.find((c) => c.composition.name === COMP_NAME)!.composition.timeline;
      return [...(tl.noAudioTrack?.components ?? []), ...(tl.cards?.components ?? [])].map((c) => [c.id, (c as { tauAnchor?: unknown }).tauAnchor, c.sortTiebreaker]);
    };
    const saved = applyEdits(staged, once.edits, { share: true }); // what the callers save
    // non-vacuous: some marker sat on a clip the pass removed, so it had to move
    const gone = new Set(once.edits.flatMap((e) => (e.type === "replaceTau" && e.newTaus.length === 0 ? [e.tauId] : [])));
    expect(anchorsOf(staged).some(([, a]) => gone.has((a as { tauId: string }).tauId))).toBe(true);
    expect(anchorsOf(saved).some(([, a]) => gone.has((a as { tauId: string }).tauId))).toBe(false);
    // The pass's own document, anchors re-placed once, is byte-identical to the one-call apply.
    expect(anchorsOf(once.project)).toEqual(anchorsOf(saved));
    expect(serializeDoc(once.project.doc)).toBe(serializeDoc(saved.doc));
    // (The old per-scrap re-place does not match it on this fixture: re-saving from each
    // intermediate timeline walks a marker a few characters. That document was only ever
    // planning scratch — callers save the one-call apply — so the edits never differed.)
  }, 120_000);

  it("an anchor batch over several applies equals the one-call apply; moved components refuse", () => {
    // The generic form (applyEdits anchorsLater / anchorBatch), sliced as a looped fix would:
    // drop clips one apply at a time, markers on them and around them, then close the batch.
    let staged = withSlivers(base, 3);
    const rc = staged.compositions.find((c) => c.composition.name === COMP_NAME)!;
    const taus = rc.composition.timeline.superTau.taus;
    const drop = taus.flatMap((t, i) => ((t.audioSegment?.duration ?? 1) < 0.3 ? [i] : []));
    expect(drop.length).toBeGreaterThan(1);
    const marked = [...new Set(drop.flatMap((i) => [i - 1, i, i + 1]))].filter((i) => i >= 0 && i < taus.length);
    staged = applyEdits(staged, [{ type: "setMarkers", compositionId: rc.composition.id, markers: marked.map((i) => ({ tauId: taus[i].id, text: `## m${i}` })) }]);
    const slices = drop.map((i) => buildRemoveTausEdits(staged, { op: "remove-taus", comp: COMP_NAME, tauIds: [taus[i].id] }));

    const oneCall = applyEdits(staged, slices.flat(), { share: true });
    const batch = beginAnchorBatch(staged);
    let cur = staged;
    for (const sl of slices) cur = applyEdits(cur, sl, { share: true, anchorsLater: true });
    cur = applyEdits(cur, [], { share: true, anchorBatch: batch });
    expect(serializeDoc(cur.doc)).toBe(serializeDoc(oneCall.doc));

    // a slice that rewrites the markers breaks the batch's premise: the close refuses, never guesses
    let bad = applyEdits(staged, slices[0], { share: true, anchorsLater: true });
    bad = applyEdits(bad, [{ type: "setMarkers", compositionId: rc.composition.id, markers: [] }], { anchorsLater: true });
    expect(() => applyEdits(bad, [], { share: true, anchorBatch: batch })).toThrow(/not the component that was saved/);
  }, 120_000);

  it("makes no offer at all when there is no labeling — never a silent clean run", () => {
    // An empty tiles map is "we know nothing", and knowing nothing must not read as silence.
    // The CLI op prints a warning for this case; the computation's job is to absorb zero.
    const staged = withSlivers(base, 2);
    const { edits, stats } = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles: {} });
    expect(stats.slivers).toBeGreaterThan(0); // there IS something to refuse — not a vacuous pass
    expect(edits).toEqual([]);
    expect(stats.absorbed).toBe(0);
    expect(stats.listen).toBe(stats.slivers); // unknown audio goes to the ear, never dismissed
  }, 120_000);

  it("deletes orphan trim stubs even without labeling — the comp shortens by just the stubs", () => {
    // 30ms stubs (the fold's TRIM_MIN) standing alone in a gap: the gesture meant delete.
    const staged = withSlivers(base, 3, 0.03);
    const before = compClips(staged);
    const { edits, stats } = computeResolveSliverEdits(staged, { compositionName: COMP_NAME, tiles: {} });
    expect(stats.deleted).toBe(stats.slivers);
    expect(stats.deleted).toBeGreaterThan(1);
    const after = applyEdits(staged, edits);
    expect(compClips(after).clips.length).toBe(before.clips.length - stats.deleted);
    expect(before.total - compClips(after).total).toBeCloseTo(stats.secondsDeleted, 6);
    assertNoDrift(after);
  }, 120_000);

  it("reports an unknown composition as zero slivers rather than throwing", () => {
    const { edits, stats } = computeResolveSliverEdits(base, { compositionName: "no-such-comp", tiles: allSilent(base) });
    expect(edits).toEqual([]);
    expect(stats.slivers).toBe(0);
  }, 60_000);
});
