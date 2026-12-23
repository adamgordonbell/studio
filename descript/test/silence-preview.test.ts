/**
 * silence-preview.test.ts — what the lane draws while a track silence is dragged is what the
 * edit silences.
 *
 * The preview (lib/fst/silence-preview.ts) reads back the spacers of the builder's own batch.
 * This checks it against the document AFTER the edit is applied, read independently: the new
 * gain:0 spacers on the track, at their place in the scene. Both gestures, many spans, off
 * the 0.1 s grid and laid exactly where asked; and a span that leaves a sliver under a frame,
 * which the preview shows folded into the silence.
 */
import { describe, it, expect } from "vitest";
import { tick } from "./tick.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";
import { EPISODES } from "./ui-edit-slice.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { previewTrackSilence, trackSilenceEdits, type TrackSilenceGesture } from "../lib/fst/silence-preview.js";
import type { ResolvedProject } from "../lib/types.js";
import type { TrackRefId } from "../lib/id-types.js";
import { trackById } from "../lib/id-types.js";

/** Every gain:0 spacer on a track, as [start, end] in scene (sequence) time. */
function spacers(p: ResolvedProject, ref: string): [number, number][] {
  const track = p.tracks.find((t) => t.mediaRef.id === ref)!;
  const out: [number, number][] = [];
  let pos = 0;
  for (const t of track.scene.timeline.superTau.taus) {
    const a = t.audioSegment;
    const d = (a?.duration ?? 0) / (a?.speed || 1);
    if (!a?.mediaRefId && d > 0) {
      const last = out[out.length - 1];
      if (last && Math.abs(last[1] - pos) < 1e-9) last[1] = pos + d;
      else out.push([pos, pos + d]);
    }
    pos += d;
  }
  return out;
}

/** The silence an edit added: spacer coverage after, minus the coverage there before (a
 *  redact at a clip edge folds the neighbouring spacer into its own, so whole spans differ). */
function added(before: [number, number][], after: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [x0, x1] of after) {
    let lo = x0;
    for (const [y0, y1] of before) {
      if (y1 <= lo + 1e-9 || y0 >= x1 - 1e-9) continue;
      if (y0 > lo + 1e-9) out.push([lo, y0]);
      lo = Math.max(lo, y1);
    }
    if (x1 > lo + 1e-9) out.push([lo, x1]);
  }
  return out.filter(([p, q]) => q - p > 1e-6);
}

/** Audio clips of a track with their scene positions. */
function audioClips(p: ResolvedProject, ref: string): { s: number; e: number }[] {
  const track = p.tracks.find((t) => t.mediaRef.id === ref)!;
  const out: { s: number; e: number }[] = [];
  let pos = 0;
  for (const t of track.scene.timeline.superTau.taus) {
    const a = t.audioSegment;
    const d = (a?.duration ?? 0) / (a?.speed || 1);
    if (a?.mediaRefId && d > 2) out.push({ s: pos, e: pos + d });
    pos += d;
  }
  return out;
}

describe.each(EPISODES)("the lane's silence preview is the range the edit applies, on %s", (_, on) => {
  const GESTURES = on.whole ? 3 : 12; // of each kind
  for (const op of ["silence-range", "redact"] as const) {
    it(`${op}: previewed spans === the spacers the applied edit added`, async () => {
      const p = on.edit();
      const rng = mulberry32(op === "redact" ? 0x51e : 0x5e1);
      let ran = 0;
      let exact = 0;
      for (let i = 0; i < 40 && ran < GESTURES; i++) {
        await tick();
        const track = p.tracks[Math.floor(rng() * p.tracks.length)];
        const ref = track.mediaRef.id as TrackRefId;
        const clips = audioClips(p, ref);
        if (clips.length === 0) continue;
        const c = clips[Math.floor(rng() * clips.length)];
        // a cut-line drag starts AT a clip edge; a marquee anywhere inside
        const len = 0.15 + rng() * 1.2;
        const s0 = op === "redact" ? c.s : c.s + rng() * (c.e - c.s - len);
        const s1 = Math.min(c.e, s0 + len);
        const g: TrackSilenceGesture = { op, track: trackById(ref), s0, s1 };
        const pv = previewTrackSilence(p, g);
        if (!pv) continue; // the edit refuses too, so the lane draws the plain gesture
        const after = applyEdits(p, trackSilenceEdits(p, g), { share: true });
        const got = added(spacers(p, ref), spacers(after, ref));
        expect(pv.map((x) => x.trackMediaRefId)).toStrictEqual(pv.map(() => ref));
        expect(pv.length).toBe(got.length);
        pv.forEach((x, k) => {
          expect(x.s0).toBeCloseTo(got[k][0], 9);
          expect(x.s1).toBeCloseTo(got[k][1], 9);
        });
        if (pv.length === 1 && Math.abs(pv[0].s0 - s0) < 1e-9 && Math.abs(pv[0].s1 - s1) < 1e-9) exact++;
        ran++;
      }
      expect(ran, "enough real gestures").toBeGreaterThanOrEqual((GESTURES * 2) / 3);
      expect(exact, "most silences land exactly where asked (no snap)").toBeGreaterThanOrEqual(ran / 2);
    }, 120_000);
  }

  on.sliceOnly("a kept sliver under a frame folds into the silence, and the preview shows it", () => {
    const p = on.edit();
    const ref = p.tracks[0].mediaRef.id as TrackRefId;
    const c = audioClips(p, ref)[0];
    const g: TrackSilenceGesture = { op: "silence-range", track: trackById(ref), s0: c.e - 1.003, s1: c.e - 0.01 };
    const pv = previewTrackSilence(p, g)!;
    expect(pv).toHaveLength(1);
    expect(pv[0].s0).toBeCloseTo(g.s0, 9);
    expect(pv[0].s1).toBeCloseTo(c.e, 9); // the 10 ms left before the clip's end went with it
    const got = added(spacers(p, ref), spacers(applyEdits(p, trackSilenceEdits(p, g), { share: true }), ref));
    expect(got).toHaveLength(1);
    expect(got[0][0]).toBeCloseTo(pv[0].s0, 9);
    expect(got[0][1]).toBeCloseTo(pv[0].s1, 9);
  });

  on.sliceOnly("an edit that would refuse previews nothing", () => {
    const p = on.edit();
    const ref = p.tracks[0].mediaRef.id as TrackRefId;
    expect(previewTrackSilence(p, { op: "silence-range", track: trackById(ref), s0: 5, s1: 5 })).toBeNull();
  });
});
