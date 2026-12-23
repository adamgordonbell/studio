/**
 * music-beds.test.ts — `descript beds`: music layers under a composition's speech.
 *
 * What has to hold:
 *   - anchor math (fixture 120): a word-start caret means that word's start on the composition
 *     clock (checked against coordinate-clock's own source→output map), a comp time resolves to
 *     the last caret at/before it plus a non-negative nudge, and the inverse reads it back;
 *   - the gap split keeps every word, grows the comp by exactly the gap, and passes the save gate;
 *   - the emitted document objects have the app-made shapes (test/fixtures/music-layer/
 *     app-made-layer.slim.json — the WAV dropped in the app on 2026-10-23): pin scene, clip,
 *     positive fades, volume effect, component, mediaRef, transcript scene, folder entries;
 *   - a whole plan (gap 3, loop ×2 crossfaded, as the live smoke test runs it) lands where the
 *     layout says, deterministically, gate-clean, and a re-run is refused.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { applyEdits } from "../lib/store/apply-edits.js";
import { lintForSave } from "../lib/lint/index.js";
import { validateDocumentDeep } from "../lib/validate-project-lib.js";
import { compSegs as resolveClock, toOutput, type Seg } from "../lib/coordinate-clock.js";
import { findComp } from "../lib/comp-edits.js";
import { musicMediaRefEdit, buildMediaTranscript } from "../lib/media-ref.js";
import {
  compAnchorPoints,
  compTimeToAnchor,
  wordToAnchor,
  findWord,
  anchorToCompTime,
  insertSpacerAtWord,
  layoutClips,
  parseBedsPlan,
  planBeds,
  applyBedsPlan,
  describeBeds,
  type BedAsset,
} from "../lib/music-beds.js";
import type { ResolvedProject, PinComponent, PinScene } from "../lib/types.js";
import { asComp, asRef } from "../lib/clock-types.js";
import { backupWithComp } from "./fixture-docs.js";

const COMP = "test-comp";
const slim = JSON.parse(readFileSync(join(__dirname, "fixtures/music-layer/app-made-layer.slim.json"), "utf-8"));
const appScene = slim.pinScenes.find((s: PinScene) => (s.timeline.superTau.taus[0].audioSegment?.effects?.length ?? 0) > 0) as PinScene;
const appComponent = slim.composition.pins.components[0] as PinComponent;

let base: ResolvedProject;

beforeAll(async () => {
  base = await backupWithComp("120/120-sequence.debackup", COMP);
});

/** Deterministic id source for the tests (the CLI uses crypto.randomUUID). */
function counterIds(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
}

/** The project with a 22.82 s music file registered (the WAV from the smoke test). */
function withMusic(project: ResolvedProject, duration = 22.82): { project: ResolvedProject; asset: BedAsset } {
  const edit = musicMediaRefEdit({ displayName: "loop-bass-test.wav", duration, channelCount: 1, assetGuid: "asset-guid-1", energies: slim.mediaRefs[0].audio.energies, mintId: counterIds("aaaaaaaa") });
  return { project: applyEdits(project, [edit]), asset: { mediaRefId: edit.mediaRef.id, duration, label: "loop-bass-test.wav" } };
}

const keys = (o: object) => Object.keys(o).sort();

// ─── Anchor math ───────────────────────────────────────────────────────────────

describe("anchor math on fixture 120 (composition clock)", () => {
  it("a word-start caret is the word's start on the composition clock, and the caret is at the word's text", () => {
    const rc = findComp(base, COMP);
    const points = compAnchorPoints(base, rc);
    expect(points.length).toBeGreaterThan(100);
    const segs: Seg[] = resolveClock(rc.taus);
    for (const p of points.slice(0, 400)) {
      const tau = rc.taus[p.tauIndex];
      expect(tau.text.string.slice(p.location, p.location + p.word.formatted.length)).toBe(p.word.formatted);
      const outs = toOutput(segs, tau.audioSegment!.mediaRefId!, Math.max(p.word.startTime, tau.audioSegment!.offset));
      expect(outs.some((o) => Math.abs(o - p.time) < 1e-6)).toBe(true);
    }
    for (let i = 1; i < points.length; i++) expect(points[i].time).toBeGreaterThanOrEqual(points[i - 1].time - 1e-9);
  });

  it("compTimeToAnchor takes the last word at/before t with a non-negative nudge; anchorToCompTime reads it back", () => {
    const rc = findComp(base, COMP);
    const points = compAnchorPoints(base, rc);
    const t0 = points[0].time;
    for (const t of [t0, t0 + 0.01, 12.34, 61.7, rc.duration / 2, rc.duration - 1]) {
      const a = compTimeToAnchor(base, rc, asComp(t), points);
      expect(a.offsetFromBaseTime).toBeGreaterThanOrEqual(0);
      expect(a.anchorTime + a.offsetFromBaseTime).toBeCloseTo(t, 5);
      expect(Number.isInteger(a.location)).toBe(true);
      const next = points.find((p) => p.time > a.anchorTime + 1e-9);
      if (next) expect(next.time).toBeGreaterThan(t - 1e-6);
      expect(anchorToCompTime(base, rc, a, points)).toBeCloseTo(t, 5);
    }
  });

  it("before the first word: the first word with a negative nudge", () => {
    const rc = findComp(base, COMP);
    const first = compAnchorPoints(base, rc)[0];
    if (first.time > 0.01) {
      const a = compTimeToAnchor(base, rc, asComp(0));
      expect(a.tauId).toBe(first.tauId);
      expect(a.offsetFromBaseTime).toBeCloseTo(-first.time, 6);
    }
  });

  it("word specs pick the n-th occurrence, nudge 0", () => {
    const rc = findComp(base, COMP);
    const points = compAnchorPoints(base, rc);
    const w = points[50].word.bare;
    const all = points.filter((p) => p.word.bare.toLowerCase() === w.toLowerCase());
    const a = wordToAnchor(base, rc, `word:${w}#${all.length}`);
    expect(a.offsetFromBaseTime).toBe(0);
    expect(a.anchorTime).toBeCloseTo(all[all.length - 1].time, 9);
    expect(findWord(base, rc, `word:${w.toUpperCase()}`).time).toBeCloseTo(all[0].time, 9);
    expect(() => wordToAnchor(base, rc, `word:${w}#${all.length + 1}`)).toThrow(/no occurrence/);
  });
});

// ─── Gap insert ────────────────────────────────────────────────────────────────

describe("insertSpacerAtWord", () => {
  it("splits [before][gap][after] at the word, keeps every word, grows the comp by the gap, gate-clean", () => {
    const rc = findComp(base, COMP);
    const points = compAnchorPoints(base, rc);
    const w = points.find((p) => p.location > 0)!;
    const { edits } = insertSpacerAtWord(rc, w, 3);
    const spec = (edits[0] as { newTaus: { mediaRefId?: string; gain?: number; duration?: number; suppressAutoMerge?: boolean; offset?: number }[] }).newTaus;
    expect(spec).toHaveLength(3);
    expect(spec[1]).toEqual({ mediaRefId: undefined, offset: 0, duration: 3, gain: 0, suppressAutoMerge: true });
    const after = applyEdits(base, edits);
    const rc2 = findComp(after, COMP);
    expect(rc2.duration).toBeCloseTo(rc.duration + 3, 6);
    expect(rc2.taus.length).toBe(rc.taus.length + 2);
    const tok = (s: string) => s.split(/\s+/).filter(Boolean);
    expect(rc2.taus.flatMap((t) => tok(t.text.string))).toEqual(rc.taus.flatMap((t) => tok(t.text.string)));
    // The word now starts 3 s later, at caret 0 of the piece after the gap.
    const moved = compAnchorPoints(after, rc2).find((p) => p.word.startTime === w.word.startTime)!;
    expect(moved.location).toBe(0);
    expect(moved.time).toBeCloseTo(w.time + 3, 6);
    expect(lintForSave(after.doc, base.doc)).toEqual([]);
  });

  it("the gap carries no words — not the recording's first seconds (the 2026-10-23 smoke-test bug)", () => {
    const rc = findComp(base, COMP);
    const points = compAnchorPoints(base, rc);
    expect(points[0].word.startTime).toBeLessThan(5); // a 5 s spacer at offset 0 would have carved this word
    const w = points.find((p) => p.location > 0 && p.time > 30)!;
    const after = applyEdits(base, insertSpacerAtWord(rc, w, 5).edits);
    const gap = findComp(after, COMP).taus.find((t) => t.audioSegment && !t.audioSegment.mediaRefId)!;
    expect(gap.text.string).toBe("\n");
    expect(gap.audioSegment!.duration).toBe(5);
  });

  it("a word at a clip's start puts the gap in front: [gap][clip]", () => {
    // Make a clip that starts on a word: open one gap mid-clip, then open another at the same word.
    const rc0 = findComp(base, COMP);
    const w0 = compAnchorPoints(base, rc0).find((p) => p.location > 0)!;
    const once = applyEdits(base, insertSpacerAtWord(rc0, w0, 1).edits);
    const rc = findComp(once, COMP);
    const w = compAnchorPoints(once, rc).find((p) => p.word.startTime === w0.word.startTime)!;
    expect(w.location).toBe(0);
    const { edits } = insertSpacerAtWord(rc, w, 1.5);
    const newTaus = (edits[0] as { newTaus: { mediaRefId?: string }[] }).newTaus;
    expect(newTaus.map((t) => !!t.mediaRefId)).toEqual([false, true]);
    const twice = applyEdits(once, edits);
    expect(findComp(twice, COMP).duration).toBeCloseTo(rc0.duration + 2.5, 6);
    expect(lintForSave(twice.doc, base.doc)).toEqual([]);
  });
});

// ─── Layout ────────────────────────────────────────────────────────────────────

describe("layoutClips", () => {
  const assets = new Map<string, BedAsset>([
    ["loop", { mediaRefId: "loop-ref", duration: 8, label: "loop.wav" }],
    ["tail", { mediaRefId: "tail-ref", duration: 4, label: "tail.wav" }],
  ]);

  it("repeats start duration − crossfade apart; inner edges fade over the crossfade, outer edges use fadeIn/fadeOut; the next clip overlaps by the crossfade", () => {
    const { layers, length } = layoutClips([{ asset: "loop", repeat: 3, crossfade: 0.25, fadeIn: 0.1, fadeOut: 1.5, gain: 0.6 }, { asset: "tail", gain: 0.6 }], assets);
    expect(layers.map((l) => l.at)).toEqual([0, 7.75, 15.5, 23.25]);
    expect(layers.map((l) => [l.fadeIn, l.fadeOut])).toEqual([[0.1, 0.25], [0.25, 0.25], [0.25, 1.5], [0, 0]]);
    expect(layers.map((l) => l.name)).toEqual(["loop 1/3", "loop 2/3", "loop 3/3", "tail"]);
    expect(layers.every((l) => l.gain === 0.6)).toBe(true);
    expect(length).toBeCloseTo(27.25, 9);
  });

  it("spreads keyframes over the repeats with interpolated edge values", () => {
    const { layers } = layoutClips([{ asset: "loop", repeat: 2, crossfade: 0, keyframes: [{ offset: 0, value: 1 }, { offset: 12, value: 0.4 }] }], assets);
    expect(layers[0].keyframes).toEqual([{ offset: 0, value: 1 }, { offset: 8, value: 0.6 }]);
    expect(layers[1].keyframes).toEqual([{ offset: 0, value: 0.6 }, { offset: 4, value: 0.4 }, { offset: 8, value: 0.4 }]);
  });

  it("refuses a trim past the file, a crossfade over half the clip, a keyframe past the group", () => {
    expect(() => layoutClips([{ asset: "loop", offset: 6, duration: 3 }], assets)).toThrow(/runs past/);
    expect(() => layoutClips([{ asset: "loop", repeat: 2, crossfade: 5 }], assets)).toThrow(/crossfade/);
    expect(() => layoutClips([{ asset: "loop", keyframes: [{ offset: 9, value: 1 }] }], assets)).toThrow(/keyframe/);
  });
});

describe("parseBedsPlan", () => {
  const ok = { assets: { loop: "/x/loop.wav" }, beds: [{ at: "word:So#1", gapBefore: 3, clips: [{ asset: "loop", repeat: 2, crossfade: 0.25 }] }] };
  it("accepts the documented shape", () => expect(parseBedsPlan(ok)).toEqual(ok));
  it.each([
    [{ ...ok, assets: {} }, /assets/],
    [{ ...ok, beds: [] }, /beds/],
    [{ ...ok, beds: [{ at: "nope", clips: [{ asset: "loop" }] }] }, /m:ss.s or seconds/],
    [{ ...ok, beds: [{ at: 3, clips: [{ asset: "tail" }] }] }, /beds\[0\]\.clips\[0\]\.asset/],
    [{ ...ok, beds: [{ at: 3, clips: [{ asset: "loop", repeat: 0 }] }] }, /repeat/],
    [{ ...ok, beds: [{ at: 3, clips: [{ asset: "loop", gian: 1 }] }] }, /gian: unknown field/],
    [{ ...ok, beds: [{ at: 3, clips: [{ asset: "loop", keyframes: [{ offset: 1 }] }] }] }, /keyframes\[0\]/],
  ])("rejects %j", (bad, msg) => expect(() => parseBedsPlan(bad)).toThrow(msg));
});

// ─── Shapes vs the app ─────────────────────────────────────────────────────────

describe("emitted shapes match the app-made layer (fixtures/music-layer)", () => {
  it("mediaRef + transcript scene + folder entries", () => {
    const { project, asset } = withMusic(base);
    const ref = project.doc.mediaLibrary.mediaRefs.find((r) => r.id === asset.mediaRefId)! as unknown as Record<string, unknown>;
    const app = slim.mediaRefs[0];
    // Everything the app writes except what only the server (assetJson.quality/size/…) or the
    // speech pipeline (receipt fields) fills in.
    expect(keys(ref)).toEqual(keys(app));
    expect(ref.assetKey).toBe(ref.id);
    expect(keys(ref.audio as object)).toEqual(keys(app.audio));
    expect((ref.audio as { diarization: unknown }).diarization).toEqual({ ...app.audio.diarization, segments: [{ ...app.audio.diarization.segments[0], timeRange: { offset: 0, duration: 22.82 } }] });
    const vo = ref.voiceover as { metadata: { alignment: unknown[]; voRefMetadataVersion: number; assetJson: { url: string } } };
    expect(vo.metadata.alignment).toEqual([]);
    expect(vo.metadata.voRefMetadataVersion).toBe(1);
    expect(vo.metadata.assetJson.url).toMatch(/^new-asset:\/\/\/alignment-[0-9a-f]+\.json$/);
    expect(keys(vo).filter((k) => !keys(app.voiceover).includes(k))).toEqual([]);

    const tr = project.doc.transcripts.find((t) => t.transcriptVoiceoverRefId === asset.mediaRefId)!;
    const appTr = slim.transcripts[0];
    expect(keys(tr)).toEqual(keys(appTr));
    expect(keys(tr.timeline)).toEqual(keys(appTr.timeline));
    expect(keys(tr.timeline.superTau.taus[0])).toEqual(keys(appTr.timeline.superTau.taus[0]));
    expect(tr.timeline.superTau.taus[0].audioSegment).toEqual({ ...appTr.timeline.superTau.taus[0].audioSegment, mediaRefId: asset.mediaRefId });
    expect(tr.name).toBe("loop-bass-test");

    expect(project.doc.rootMediaFileFolder!.items).toContainEqual({ id: asset.mediaRefId, type: "media_reference" });
    expect(project.doc.rootMediaFolder!.items as unknown[]).toContain(tr.id);
    expect(() => applyEdits(project, [musicMediaRefEdit({ displayName: "x.wav", duration: 1, channelCount: 1, assetGuid: "g", mintId: counterIds("aaaaaaaa") })])).toThrow(/already exists/);
  });

  it("create-project's transcript scene keeps its own shape (cues track, isScriptClip, minted vo-meta id)", () => {
    const t = buildMediaTranscript({ name: "x", mediaRefId: "r", duration: 5, mintId: counterIds("bbbbbbbb"), style: "create-project" });
    expect(keys(t.timeline)).toContain("cues");
    expect(t.timeline.superTau.taus[0].isScriptClip).toBe(false);
    expect((t.timeline as unknown as { LEGACY_voiceoverMetadataTrack: { id: string } }).LEGACY_voiceoverMetadataTrack.id).not.toBe("temp:vo-meta-track");
  });

  it("a clip that starts partway into its WAV has its keyframes on the WAV's clock, as the app keeps them", () => {
    const { project, asset } = withMusic(base);
    const a = compTimeToAnchor(project, findComp(project, COMP), asComp(30));
    const out = applyEdits(project, [
      {
        type: "addMusicLayer",
        compositionId: findComp(project, COMP).composition.id,
        anchorTauId: a.tauId,
        location: a.location,
        offsetFromBaseTime: a.offsetFromBaseTime,
        mediaRefId: asset.mediaRefId,
        offset: asRef(2.5),
        duration: 10,
        keyframes: [{ offset: 0, value: 1 }, { offset: 4, value: 1 }, { offset: 5, value: 0.3 }],
      },
    ]);
    const seg = out.doc.pinScenes!.at(-1)!.timeline.superTau.taus[0].audioSegment!;
    expect(seg.offset).toBe(2.5);
    expect((seg.effects![0] as unknown as { keyframes: unknown }).keyframes).toEqual([{ offset: 2.5, value: 1 }, { offset: 6.5, value: 1 }, { offset: 7.5, value: 0.3 }]);
  });

  it("pin scene, clip, positive fades, volume automation and component", () => {
    const { project, asset } = withMusic(base);
    const rc = findComp(project, COMP);
    const a = compTimeToAnchor(project, rc, asComp(30));
    const out = applyEdits(project, [
      {
        type: "addMusicLayer",
        compositionId: rc.composition.id,
        anchorTauId: a.tauId,
        location: a.location,
        offsetFromBaseTime: a.offsetFromBaseTime,
        mediaRefId: asset.mediaRefId,
        offset: asRef(0),
        duration: 18.8,
        fadeIn: 0.63,
        fadeOut: 0.23,
        keyframes: [{ offset: 1.6, value: 2.375 }, { offset: 2.3, value: 0.58 }],
      },
    ]);
    const scene = out.doc.pinScenes!.at(-1)!;
    expect(keys(scene)).toEqual(keys(appScene));
    expect(keys(scene.timeline)).toEqual(keys(appScene.timeline));
    expect(keys(scene.timeline.superTau)).toEqual(keys(appScene.timeline.superTau));
    const tau = scene.timeline.superTau.taus[0];
    const appTau = appScene.timeline.superTau.taus[0];
    expect(keys(tau)).toEqual(keys(appTau));
    expect(keys(tau.audioSegment!)).toEqual(keys(appTau.audioSegment!));
    expect(tau.text).toEqual({ string: "", attributes: [] });
    expect(tau.audioSegment!.audioFades).toEqual({ fadeInDuration: 0.63, fadeOutDuration: 0.23 });
    expect(keys(tau.audioSegment!.audioFades!)).toEqual(keys(appTau.audioSegment!.audioFades!));
    const vol = tau.audioSegment!.effects![0] as unknown as Record<string, unknown>;
    const appVol = appTau.audioSegment!.effects![0] as unknown as Record<string, unknown>;
    expect(keys(vol)).toEqual(keys(appVol));
    expect(vol.type).toBe("volume");
    expect(vol.keyframes).toEqual([{ offset: 1.6, value: 2.375 }, { offset: 2.3, value: 0.58 }]);
    expect(scene.timeline.LEGACY_voiceoverMetadataTrack).toEqual(appScene.timeline.LEGACY_voiceoverMetadataTrack);
    expect(scene.name).toBe("loop-bass-test");

    const comp = findComp(out, COMP).composition;
    const c = (comp.timeline.pins!.components as PinComponent[]).find((x) => x.sceneId === scene.id)!;
    expect(keys(c)).toEqual(keys(appComponent));
    expect(c.endAnchor).toEqual({ type: "endOfComposition" });
    expect(c.tauAnchor).toEqual({ tauId: a.tauId, location: a.location });
    expect(c.offsetFromBaseTime).toBe(a.offsetFromBaseTime);
    expect(lintForSave(out.doc, project.doc)).toEqual([]);
  });
});

// ─── A whole plan ──────────────────────────────────────────────────────────────

describe("applyBedsPlan — the smoke-test plan (gap 3, loop ×2, crossfade 0.25)", () => {
  function run(anchor?: "each" | "bed") {
    const { project, asset } = withMusic(base);
    const rc = findComp(project, COMP);
    const target = compAnchorPoints(project, rc).find((p) => p.time > 40 && p.location > 0)!;
    const spec = parseBedsPlan({
      assets: { loop: "music/loop-bass-test.wav" },
      beds: [{ at: `${target.time}`, gapBefore: 3, ...(anchor ? { anchor } : {}), clips: [{ asset: "loop", repeat: 2, crossfade: 0.25, gain: 0.6, fadeIn: 0.5, fadeOut: 2 }] }],
    });
    const plan = planBeds(project, COMP, spec, new Map([["loop", asset]]));
    return { project, target, plan, result: applyBedsPlan(project, plan) };
  }

  it("opens the gap and lays both repeats where the layout says, gate-clean", () => {
    const { project, target, result } = run();
    const rc0 = findComp(project, COMP);
    const rc = findComp(result.project, COMP);
    expect(rc.duration).toBeCloseTo(rc0.duration + 3, 6);
    const pins = rc.composition.timeline.pins!.components as PinComponent[];
    expect(pins).toHaveLength(2);
    const points = compAnchorPoints(result.project, rc);
    const starts = pins.map((c) => anchorToCompTime(result.project, rc, { ...c.tauAnchor, offsetFromBaseTime: c.offsetFromBaseTime }, points)).sort((a, b) => a - b);
    expect(starts[0]).toBeCloseTo(target.time, 5); // the gap opens where the word was
    expect(starts[1]).toBeCloseTo(target.time + 22.82 - 0.25, 5);
    const fades = result.project.doc.pinScenes!.map((s) => s.timeline.superTau.taus[0].audioSegment!.audioFades);
    expect(fades).toEqual([{ fadeInDuration: 0.5, fadeOutDuration: 0.25 }, { fadeInDuration: 0.25, fadeOutDuration: 2 }]);
    expect(result.project.doc.pinScenes!.every((s) => s.timeline.superTau.taus[0].audioSegment!.gain === 0.6)).toBe(true);
    // The first layer sits on the word after the gap, nudged back over the gap.
    const first = pins.find((c) => c.offsetFromBaseTime! < 0)!;
    expect(first.offsetFromBaseTime).toBeCloseTo(-3, 9);
    expect(first.tauAnchor.location).toBe(0);
    expect(lintForSave(result.project.doc, project.doc)).toEqual([]);
    expect(validateDocumentDeep(result.project.doc).errors).toEqual([]);
    const lines = describeBeds(run().plan, result);
    expect(lines.join("\n")).toMatch(/gap {5}3\.00 s of silence/);
    expect(lines.filter((l) => l.includes("layer "))).toHaveLength(2);
  });

  it("anchor: bed puts every layer on the bed's start caret", () => {
    const { result } = run("bed");
    const pins = findComp(result.project, COMP).composition.timeline.pins!.components as PinComponent[];
    expect(new Set(pins.map((c) => `${c.tauAnchor.tauId}@${c.tauAnchor.location}`)).size).toBe(1);
    expect(pins.map((c) => c.offsetFromBaseTime).sort((a, b) => a! - b!)).toEqual([-3, -3 + 22.82 - 0.25].map((x) => Math.round(x * 1e6) / 1e6));
  });

  it("is deterministic, and a second run over its own output is refused", () => {
    const a = run().result.project.doc;
    const b = run().result.project.doc;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const { result, plan } = run();
    // Re-running the layer edits against the result: same anchor/nudge/span/seed → same scene id.
    expect(() => applyEdits(result.project, result.applied[0].pins.edits)).toThrow(/already exists/);
    expect(plan.beds[0].layers).toHaveLength(2);
  });

  it("two beds: the later one is laid first, so the earlier gap carries it along", () => {
    const { project, asset } = withMusic(base);
    const rc = findComp(project, COMP);
    const pts = compAnchorPoints(project, rc).filter((p) => p.location > 0);
    const w1 = pts.find((p) => p.time > 20)!, w2 = pts.find((p) => p.time > 120)!;
    const spec = parseBedsPlan({
      assets: { loop: "/x/loop.wav" },
      beds: [
        { at: w1.time, gapBefore: 2, clips: [{ asset: "loop", duration: 5 }] },
        { at: w2.time, gapBefore: 1, clips: [{ asset: "loop", duration: 5 }] },
      ],
    });
    const res = applyBedsPlan(project, planBeds(project, COMP, spec, new Map([["loop", asset]])));
    const rc2 = findComp(res.project, COMP);
    const points = compAnchorPoints(res.project, rc2);
    const starts = (rc2.composition.timeline.pins!.components as PinComponent[])
      .map((c) => anchorToCompTime(res.project, rc2, { ...c.tauAnchor, offsetFromBaseTime: c.offsetFromBaseTime }, points))
      .sort((a, b) => a - b);
    expect(starts[0]).toBeCloseTo(w1.time, 5);
    expect(starts[1]).toBeCloseTo(w2.time + 2, 5); // pushed by bed 0's gap
    expect(rc2.duration).toBeCloseTo(rc.duration + 3, 6);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });
});
