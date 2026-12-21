/**
 * fst-reality-audio.spec.ts — Gate 2 of client reality playback: PCM equivalence of the
 * client schedule renderer vs the server mixer (/audio), on the ep122 ui-edit fixture.
 *
 * READ-ONLY: this spec never posts an edit — every request is /doc, /audio, /audition.
 * Runs against the per-worker offline fixture server (test/fst-offline-server.ts).
 *
 * Phase 1 (this file's standing core): the harness itself, self-validated.
 *  - a no-op schedule of a PLAIN window (inside one kept clip) matches the /audio oracle
 *  - a hand-made two-slice schedule over a real cut join matches the oracle, which pins
 *    the server's overlapping 5ms equal-power seam (concatWithXfade shrinks the output
 *    by 5ms per join; the candidate reproduces it by overlapping fade-out and fade-in)
 *  - MANDATORY red-tests (permanent, not scaffolding): the comparator must CATCH a
 *    50ms slice shift (alignment), a dropped seam xfade (click), a muted lane (envelope).
 *
 * Phase 2 (the Gate-2 wiring): the same comparison over windows derived by the REAL
 * realityWindow (client/reality-schedule.ts) — mid-clip, cut joins, multi-seam spans,
 * seg-boundary-aligned edges. Comp-level silence spans are covered conditionally: this
 * fixture's comps carry none (track-level redacts live inside the per-lane reads, so
 * they are byte-identical on both paths by construction), and creating one would mutate
 * the fixture — the plan's hard rule. The silence test arms itself if a silence seg
 * ever appears; until then the silence layout is pinned by Gate 1 and the very same
 * crossfade math is PCM-proven at cut joins.
 */

import type { Page, APIRequestContext } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import * as path from "node:path";
import { build } from "esbuild";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveView } from "../client/derive.js";
import type { DescriptDocument } from "../lib/types.js";
import type { WindowJob, WindowResult, Mutation } from "./reality/harness-entry.js";
import type { PreviewInput, TrackWindowSlices } from "../client/preview-schedule.js";
import {
  realityWindow,
  rebaseWindowSlices,
  mapWindowToRaw,
  type RealitySeg,
  type RefScenes,
} from "../client/reality-schedule.js";
import { pageWindowSlices, PAGE_SEC } from "../client/reality-buffers.js";

const COMP = "ui-edit-fixture";
const SR = 16000; // PEAKS_CACHE_SR — the server's decode/render rate
const XFADE = 0.005; // concatWithXfade's seam width

interface KeptSeg {
  type: string;
  playable?: boolean;
  sourceId: string;
  sourceStart: number;
  sourceEnd: number;
  outStart: number;
  outEnd: number;
  speed: number;
}

interface View {
  segments: KeptSeg[];
  refTracks: Record<string, string[]>;
  refScenes: RefScenes;
}

async function getView(req: APIRequestContext): Promise<View> {
  const r = await req.get(`/doc?comp=${COMP}`);
  expect(r.ok()).toBeTruthy();
  const dd = (await r.json()) as { doc: DescriptDocument };
  const rp = resolveProject(dd.doc);
  const rc =
    rp.compositions.find((c) => (c.composition.name ?? "?") === COMP) ??
    rp.compositions.find((c) => (c.composition.name ?? "?").toLowerCase().includes(COMP.toLowerCase()));
  expect(rc, `composition ${COMP} present in /doc`).toBeTruthy();
  const v = deriveView(rp, rc!, { threshold: 5 });
  return { segments: v.segments as unknown as KeptSeg[], refTracks: v.refTracks, refScenes: v.refScenes };
}

const kept = (v: View): KeptSeg[] => v.segments.filter((s) => s.type === "kept" && s.playable !== false);

/** Longest speed=1 kept clip — the plain-window host. */
function plainHost(v: View): KeptSeg {
  const c = kept(v)
    .filter((s) => (s.speed ?? 1) === 1)
    .sort((a, b) => b.outEnd - b.outStart - (a.outEnd - a.outStart))[0];
  expect(c, "fixture has a speed=1 kept clip").toBeTruthy();
  expect(c.outEnd - c.outStart, "longest kept clip is long enough for a plain window").toBeGreaterThan(4);
  return c;
}

/** RMS of a mono 16-bit WAV byte slab (the /audition premix response). */
function wavRms(bytes: Buffer): number {
  let off = 12;
  while (off + 8 <= bytes.length) {
    const id = bytes.toString("ascii", off, off + 4);
    const size = bytes.readUInt32LE(off + 4);
    if (id === "data") {
      let s = 0;
      const n = Math.floor(size / 2);
      for (let i = 0; i < n; i++) {
        const x = bytes.readInt16LE(off + 8 + i * 2) / 32768;
        s += x * x;
      }
      return Math.sqrt(s / Math.max(1, n));
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

/** Consecutive playable kept clips, same ref, contiguous comp time, forward source gap
 *  ≤ 8s — real cut joins whose oracle render carries one 5ms seam. Ranked by boundary
 *  energy (min of the two 50ms flanks) so the seam under test actually carries signal —
 *  a dropped xfade at a pause-seam is inaudible by construction and validates nothing. */
async function cutJoinPair(v: View, req: APIRequestContext): Promise<[KeptSeg, KeptSeg]> {
  const ks = kept(v);
  const candidates: [KeptSeg, KeptSeg][] = [];
  for (let i = 0; i + 1 < ks.length; i++) {
    const a = ks[i];
    const b = ks[i + 1];
    if ((a.speed ?? 1) !== 1 || (b.speed ?? 1) !== 1) continue;
    if (a.sourceId !== b.sourceId) continue;
    if (Math.abs(a.outEnd - b.outStart) > 1e-6) continue; // comp-contiguous (marker between is non-playable)
    const gap = b.sourceStart - a.sourceEnd;
    if (gap < 0 || gap > 8) continue; // forward, modest — one /audition span covers both
    if (a.outEnd - a.outStart < 2.5 || b.outEnd - b.outStart < 2.5) continue;
    candidates.push([a, b]);
  }
  expect(candidates.length, "fixture has a contiguous same-ref cut-join pair").toBeGreaterThan(0);
  const W = 0.05;
  const scored = await Promise.all(
    candidates.map(async ([a, b]) => {
      const flank = async (s0: number, s1: number): Promise<number> => {
        const r = await req.get(`/audition?s0=${s0}&s1=${s1}&ref=${encodeURIComponent(a.sourceId)}`);
        return wavRms(await r.body());
      };
      const [ra, rb] = await Promise.all([flank(a.sourceEnd - W, a.sourceEnd), flank(b.sourceStart, b.sourceStart + W)]);
      return { pair: [a, b] as [KeptSeg, KeptSeg], score: Math.min(ra, rb) };
    }),
  );
  scored.sort((x, y) => y.score - x.score);
  return scored[0].pair;
}

/** Per-lane /audition fetches for one ref over [s0,s1]. */
function lanesFor(v: View, ref: string, s0: number, s1: number): { lanes: WindowJob["lanes"]; n: number } {
  const names = v.refTracks[ref] ?? [];
  expect(names.length, `refTracks has lanes for ${ref}`).toBeGreaterThan(0);
  const lanes = names.map((_, k) => ({
    bufferKey: `${ref}:${k}`,
    url: `/audition?s0=${s0}&s1=${s1}&track=${k}&ref=${encodeURIComponent(ref)}`,
  }));
  return { lanes, n: names.length };
}

/** Plain window job: [c0,c1] strictly inside one kept clip → one slice per lane, no seams. */
function plainJob(v: View, mutate?: Mutation): WindowJob {
  const c = plainHost(v);
  const pad = Math.min(1, (c.outEnd - c.outStart) / 8);
  const span = Math.min(8, c.outEnd - c.outStart - 2 * pad);
  const c0 = c.outStart + pad;
  const c1 = c0 + span;
  const s0 = c.sourceStart + (c0 - c.outStart);
  const s1 = s0 + span;
  const { lanes, n } = lanesFor(v, c.sourceId, s0, s1);
  const windowSlices: TrackWindowSlices[] = lanes.map((l, k) => ({
    trackIdx: k,
    bufferKey: l.bufferKey,
    slices: [{ srcOffset: 0, destTime: 0, dur: span, speed: 1 }],
  }));
  const input: PreviewInput = { windowSlices, windowDur: span, trackCount: n };
  return { oracleUrl: `/audio?comp=${COMP}&c0=${c0}&c1=${c1}`, input, lanes, seamTimes: [], mutate };
}

/** Cut-join window job: [c0,c1] straddling a real cut — two slices per lane, the second
 *  pulled back 5ms so the player's fade-out/fade-in overlap reproduces concatWithXfade. */
async function cutJoinJob(v: View, req: APIRequestContext, mutate?: Mutation): Promise<WindowJob> {
  const [a, b] = await cutJoinPair(v, req);
  const da = Math.min(4, a.outEnd - a.outStart - 0.5);
  const dbb = Math.min(4, b.outEnd - b.outStart - 0.5);
  const c0 = a.outEnd - da;
  const c1 = b.outStart + dbb;
  const ssA = a.sourceStart + (c0 - a.outStart);
  const seA = ssA + da;
  const ssB = b.sourceStart;
  const seB = ssB + dbb;
  const f0 = ssA; // one fetch span covers both source ranges (gap ≤ 8s)
  const f1 = seB;
  const { lanes, n } = lanesFor(v, a.sourceId, f0, f1);
  const windowSlices: TrackWindowSlices[] = lanes.map((l, k) => ({
    trackIdx: k,
    bufferKey: l.bufferKey,
    slices: [
      { srcOffset: ssA - f0, destTime: 0, dur: da, speed: 1 },
      { srcOffset: ssB - f0, destTime: da - XFADE, dur: dbb, speed: 1 },
    ],
  }));
  const seam = da - XFADE / 2;
  const input: PreviewInput = { windowSlices, windowDur: da + dbb - XFADE, trackCount: n };
  expect(seA, "cut join really skips source time").toBeLessThanOrEqual(ssB + 1e-9);
  return { oracleUrl: `/audio?comp=${COMP}&c0=${c0}&c1=${c1}`, input, lanes, seamTimes: [seam], mutate };
}

/** Phase-2 job builder: derive the window through the REAL realityWindow and feed the
 *  same harness. This is the exact schedule the transport will play. */
function realityJob(v: View, c0: number, c1: number): WindowJob {
  const w = realityWindow(v.segments as unknown as RealitySeg[], v.refTracks, c0, c1);
  expect(w.eligible, `realityWindow eligible for [${c0.toFixed(2)},${c1.toFixed(2)}] (reason: ${w.reason})`).toBe(true);
  expect(w.fetchSpans).toHaveLength(1);
  const span = w.fetchSpans[0];
  const { lanes } = lanesFor(v, span.ref, span.s0, span.s1);
  const input: PreviewInput = {
    windowSlices: rebaseWindowSlices(w.windowSlices, span.s0),
    windowDur: w.windowDur,
    trackCount: w.trackCount,
  };
  return { oracleUrl: `/audio?comp=${COMP}&c0=${c0}&c1=${c1}`, input, lanes, seamTimes: w.seamTimes };
}

/** Paged variant of realityJob: slices split on the canonical 30s page grid, one
 *  aligned /audition per (lane, page) — the transport's steady-state fetch shape. */
function pagedRealityJob(v: View, c0: number, c1: number): WindowJob {
  const w = realityWindow(v.segments as unknown as RealitySeg[], v.refTracks, c0, c1);
  expect(w.eligible, `realityWindow eligible for [${c0.toFixed(2)},${c1.toFixed(2)}] (reason: ${w.reason})`).toBe(true);
  const ref = w.fetchSpans[0].ref;
  const names = v.refTracks[ref] ?? [];
  const { windowSlices, pages } = pageWindowSlices(ref, w.windowSlices);
  const lanes: WindowJob["lanes"] = [];
  for (const k of pages) {
    names.forEach((_, t) => {
      lanes.push({
        bufferKey: `${ref}:${t}@${k}`,
        url: `/audition?s0=${k * PAGE_SEC}&s1=${(k + 1) * PAGE_SEC}&track=${t}&ref=${encodeURIComponent(ref)}`,
      });
    });
  }
  const input: PreviewInput = { windowSlices, windowDur: w.windowDur, trackCount: w.trackCount };
  return { oracleUrl: `/audio?comp=${COMP}&c0=${c0}&c1=${c1}`, input, lanes, seamTimes: w.seamTimes };
}

/** Handoff C job builder: comp window → realityWindow → seq→raw hop (mapWindowToRaw
 *  over the view's refScenes) → 30s raw pages. Lane fetches are `raw=1` — file PCM,
 *  label clock, the immutable page substrate. This is the transport's post-C3 shape. */
function rawRealityJob(v: View, c0: number, c1: number, scenes?: RefScenes, mutate?: Mutation): WindowJob {
  const w0 = realityWindow(v.segments as unknown as RealitySeg[], v.refTracks, c0, c1);
  expect(w0.eligible, `realityWindow eligible for [${c0.toFixed(2)},${c1.toFixed(2)}] (reason: ${w0.reason})`).toBe(true);
  const w = mapWindowToRaw(w0, scenes ?? v.refScenes);
  expect(w.eligible, `mapWindowToRaw eligible (reason: ${w.reason})`).toBe(true);
  const ref = w.fetchSpans[0].ref;
  const names = v.refTracks[ref] ?? [];
  const { windowSlices, pages } = pageWindowSlices(ref, w.windowSlices);
  const lanes: WindowJob["lanes"] = [];
  for (const k of pages) {
    names.forEach((_, t) => {
      lanes.push({
        bufferKey: `${ref}:${t}@${k}`,
        url: `/audition?s0=${k * PAGE_SEC}&s1=${(k + 1) * PAGE_SEC}&track=${t}&ref=${encodeURIComponent(ref)}&raw=1`,
      });
    });
  }
  const input: PreviewInput = { windowSlices, windowDur: w.windowDur, trackCount: w.trackCount };
  return { oracleUrl: `/audio?comp=${COMP}&c0=${c0}&c1=${c1}`, input, lanes, seamTimes: w.seamTimes, mutate };
}

/** A comp window that spans a TRACK REDACT: a lane-scene gap overlapping a kept clip's
 *  source span, with ≥`minDur` of hole and context on both sides. Returns the window
 *  plus which lane carries the hole. Null when the fixture carries none (self-arming). */
function redactWindow(v: View, minDur = 0.5): { c0: number; c1: number; ref: string; lane: number } | null {
  for (const [ref, laneScenes] of Object.entries(v.refScenes)) {
    for (let li = 0; li < laneScenes.length; li++) {
      const sc = laneScenes[li];
      if (!sc) continue;
      let prevEnd: number | null = null;
      for (const sg of sc) {
        if (prevEnd !== null && sg.outStart - prevEnd > minDur) {
          const [g0, g1] = [prevEnd, sg.outStart];
          for (const k of kept(v)) {
            if (k.sourceId !== ref || (k.speed ?? 1) !== 1) continue;
            const lo = Math.max(g0, k.sourceStart);
            const hi = Math.min(g1, k.sourceEnd);
            if (hi - lo < minDur) continue;
            const c0 = k.outStart + (lo - k.sourceStart);
            const c1 = k.outStart + (hi - k.sourceStart);
            const a = Math.max(k.outStart, c0 - 2);
            const b = Math.min(k.outEnd, c1 + 2);
            if (c0 - a < 0.5 || b - c1 < 0.5) continue; // need voiced context on both sides
            return { c0: a, c1: b, ref, lane: li };
          }
        }
        prevEnd = sg.outStart + (sg.srcEnd - sg.srcStart) / sg.speed;
      }
    }
  }
  return null;
}

let harnessJs = "";

async function runJob(page: Page, job: WindowJob): Promise<WindowResult> {
  await page.goto("/edit-state"); // any same-origin page; the harness does its own fetches
  await page.addScriptTag({ content: harnessJs });
  return page.evaluate(
    ([j, sr]) => window.__reality.compareWindow(j as WindowJob, sr as number),
    [job, SR] as const,
  );
}

const detail = (r: WindowResult): string => JSON.stringify(r, null, 2);

test.describe("Gate 2 — PCM equivalence harness (read-only)", () => {
  test.beforeAll(async () => {
    const entry = path.join(__dirname, "reality", "harness-entry.ts");
    const res = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: "es2022",
      logLevel: "silent",
    });
    harnessJs = res.outputFiles[0].text;
  });

  test("self-validation: plain window, no-op schedule matches /audio", async ({ page, request }) => {
    const v = await getView(request);
    const r = await runJob(page, plainJob(v));
    expect(r.ok, `plain window verdict:\n${detail(r)}`).toBe(true);
  });

  test("cut join: two-slice overlap schedule matches the server seam", async ({ page, request }) => {
    const v = await getView(request);
    const r = await runJob(page, await cutJoinJob(v, request));
    expect(r.ok, `cut-join window verdict:\n${detail(r)}`).toBe(true);
  });

  test("red: shifting one slice by 50ms must FAIL alignment", async ({ page, request }) => {
    const v = await getView(request);
    const r = await runJob(page, plainJob(v, { shift: { bufferKey: "__dominant__", by: 0.05 } }));
    expect(r.alignment.ok, `alignment should have caught a 50ms shift:\n${detail(r)}`).toBe(false);
  });

  test("red: dropping the seam xfade must FAIL the click detector", async ({ page, request }) => {
    const v = await getView(request);
    const job = await cutJoinJob(v, request);
    job.mutate = { dropXfadeAt: job.seamTimes[0] };
    const r = await runJob(page, job);
    expect(r.seamsOk, `click detector should have caught a dropped xfade:\n${detail(r)}`).toBe(false);
  });

  test("red: muting one lane must FAIL the envelope check", async ({ page, request }) => {
    const v = await getView(request);
    const r = await runJob(page, plainJob(v, { muteLane: "__dominant__" }));
    expect(r.envelope.ok, `envelope should have caught a muted lane:\n${detail(r)}`).toBe(false);
  });

  // ── phase 2: windows derived by the real realityWindow ──

  test("reality: mid-clip window matches /audio", async ({ page, request }) => {
    const v = await getView(request);
    const c = plainHost(v);
    const c0 = c.outStart + 2;
    const c1 = c0 + Math.min(6, c.outEnd - c0 - 1);
    const r = await runJob(page, realityJob(v, c0, c1));
    expect(r.ok, `reality mid-clip verdict:\n${detail(r)}`).toBe(true);
  });

  test("reality: cut-join window matches /audio (seam under signal)", async ({ page, request }) => {
    const v = await getView(request);
    const [a, b] = await cutJoinPair(v, request);
    const c0 = a.outEnd - Math.min(3, a.outEnd - a.outStart - 0.5);
    const c1 = b.outStart + Math.min(3, b.outEnd - b.outStart - 0.5);
    const job = realityJob(v, c0, c1);
    expect(job.seamTimes, "reality window carries the cut-join seam").toHaveLength(1);
    const r = await runJob(page, job);
    expect(r.ok, `reality cut-join verdict:\n${detail(r)}`).toBe(true);
  });

  test("reality: multi-seam window matches /audio", async ({ page, request }) => {
    const v = await getView(request);
    // three consecutive comp-contiguous kept clips → a window with two cut joins
    const ks = kept(v);
    let trio: [KeptSeg, KeptSeg, KeptSeg] | null = null;
    for (let i = 0; i + 2 < ks.length; i++) {
      const [a, b, c] = [ks[i], ks[i + 1], ks[i + 2]];
      if (Math.abs(a.outEnd - b.outStart) < 1e-6 && Math.abs(b.outEnd - c.outStart) < 1e-6 && a.sourceId === b.sourceId && b.sourceId === c.sourceId) {
        trio = [a, b, c];
        break;
      }
    }
    expect(trio, "fixture has three consecutive kept clips").toBeTruthy();
    const [a, , c] = trio!;
    const c0 = a.outEnd - Math.min(2, a.outEnd - a.outStart - 0.5);
    const c1 = c.outStart + Math.min(2, c.outEnd - c.outStart - 0.5);
    const job = realityJob(v, c0, c1);
    expect(job.seamTimes.length).toBe(2);
    const r = await runJob(page, job);
    expect(r.ok, `reality multi-seam verdict:\n${detail(r)}`).toBe(true);
  });

  test("reality: window aligned exactly to clip boundaries matches /audio", async ({ page, request }) => {
    const v = await getView(request);
    const c = plainHost(v);
    const r = await runJob(page, realityJob(v, c.outStart, c.outEnd));
    expect(r.ok, `reality boundary-aligned verdict:\n${detail(r)}`).toBe(true);
  });

  test("reality: paged buffers (30s grid, split slices) match /audio", async ({ page, request }) => {
    const v = await getView(request);
    // The multi-seam window again, but rendered from canonical page buffers with
    // slices split at page boundaries — the transport's steady-state fetch shape.
    // Its fetch span crosses a 30s grid line, so at least one slice really splits.
    const ks = kept(v);
    let win: [number, number] | null = null;
    for (let i = 0; i + 1 < ks.length; i++) {
      const [a, b] = [ks[i], ks[i + 1]];
      if (Math.abs(a.outEnd - b.outStart) > 1e-6 || a.sourceId !== b.sourceId) continue;
      const c0 = a.outEnd - Math.min(3, a.outEnd - a.outStart - 0.5);
      const c1 = b.outStart + Math.min(3, b.outEnd - b.outStart - 0.5);
      const w = realityWindow(v.segments as unknown as RealitySeg[], v.refTracks, c0, c1);
      if (!w.eligible) continue;
      const { pages } = pageWindowSlices(w.fetchSpans[0].ref, w.windowSlices);
      if (pages.length >= 2) {
        win = [c0, c1];
        break;
      }
    }
    expect(win, "a window whose source span crosses a 30s page line").toBeTruthy();
    const job = pagedRealityJob(v, win![0], win![1]);
    expect(job.lanes.length).toBeGreaterThanOrEqual(4); // ≥2 pages × 2 lanes
    const r = await runJob(page, job);
    expect(r.ok, `paged reality verdict:\n${detail(r)}`).toBe(true);
  });

  // ── Handoff C: the same PCM proof through RAW immutable pages (seq→raw hop) ──

  test("raw: mid-clip window matches /audio through raw pages", async ({ page, request }) => {
    const v = await getView(request);
    const c = plainHost(v);
    const c0 = c.outStart + 2;
    const c1 = c0 + Math.min(6, c.outEnd - c0 - 1);
    const r = await runJob(page, rawRealityJob(v, c0, c1));
    expect(r.ok, `raw mid-clip verdict:\n${detail(r)}`).toBe(true);
  });

  test("raw: cut-join window matches /audio through raw pages", async ({ page, request }) => {
    const v = await getView(request);
    const [a, b] = await cutJoinPair(v, request);
    const c0 = a.outEnd - Math.min(3, a.outEnd - a.outStart - 0.5);
    const c1 = b.outStart + Math.min(3, b.outEnd - b.outStart - 0.5);
    const job = rawRealityJob(v, c0, c1);
    expect(job.seamTimes, "raw window carries the cut-join seam").toHaveLength(1);
    const r = await runJob(page, job);
    expect(r.ok, `raw cut-join verdict:\n${detail(r)}`).toBe(true);
  });

  test("raw: multi-seam window matches /audio through raw pages", async ({ page, request }) => {
    const v = await getView(request);
    const ks = kept(v);
    let trio: [KeptSeg, KeptSeg, KeptSeg] | null = null;
    for (let i = 0; i + 2 < ks.length; i++) {
      const [a, b, c] = [ks[i], ks[i + 1], ks[i + 2]];
      if (Math.abs(a.outEnd - b.outStart) < 1e-6 && Math.abs(b.outEnd - c.outStart) < 1e-6 && a.sourceId === b.sourceId && b.sourceId === c.sourceId) {
        trio = [a, b, c];
        break;
      }
    }
    expect(trio, "fixture has three consecutive kept clips").toBeTruthy();
    const [a, , c] = trio!;
    const c0 = a.outEnd - Math.min(2, a.outEnd - a.outStart - 0.5);
    const c1 = c.outStart + Math.min(2, c.outEnd - c.outStart - 0.5);
    const job = rawRealityJob(v, c0, c1);
    expect(job.seamTimes.length).toBe(2);
    const r = await runJob(page, job);
    expect(r.ok, `raw multi-seam verdict:\n${detail(r)}`).toBe(true);
  });

  test("raw: window aligned exactly to clip boundaries matches /audio", async ({ page, request }) => {
    const v = await getView(request);
    const c = plainHost(v);
    const r = await runJob(page, rawRealityJob(v, c.outStart, c.outEnd));
    expect(r.ok, `raw boundary-aligned verdict:\n${detail(r)}`).toBe(true);
  });

  test("raw: window spanning a TRACK REDACT matches /audio (the hole is client-side)", async ({ page, request }) => {
    const v = await getView(request);
    // Self-arming (same rule as the comp-silence test): needs a lane-scene gap
    // overlapping a kept span. This fixture carries two (cut-sound rows on lane 0).
    const rw = redactWindow(v);
    test.skip(!rw, "fixture has no track redact overlapping a kept clip");
    const r = await runJob(page, rawRealityJob(v, rw!.c0, rw!.c1));
    expect(r.ok, `raw track-redact verdict:\n${detail(r)}`).toBe(true);
  });

  test("red: playing THROUGH a redact spacer must FAIL the envelope", async ({ page, request }) => {
    const v = await getView(request);
    const rw = redactWindow(v);
    test.skip(!rw, "fixture has no track redact overlapping a kept clip");
    // Defective mapping: the redacted lane's scene replaced by identity — the raw page
    // plays straight through the spacer (the exact bug class raw pages could hide).
    const defective: RefScenes = { ...v.refScenes, [rw!.ref]: v.refScenes[rw!.ref].map((sc, i) => (i === rw!.lane ? null : sc)) };
    const r = await runJob(page, rawRealityJob(v, rw!.c0, rw!.c1, defective));
    expect(r.envelope.ok, `envelope should have caught audio played through a spacer:\n${detail(r)}`).toBe(false);
  });

  test("red: shifting one lane's seq→raw mapping by 50ms must FAIL alignment", async ({ page, request }) => {
    const v = await getView(request);
    const c = plainHost(v);
    const c0 = c.outStart + 2;
    const c1 = c0 + Math.min(6, c.outEnd - c0 - 1);
    const job = rawRealityJob(v, c0, c1, undefined, { shiftLaneSrc: { lane: "__dominant__", by: 0.05 } });
    const r = await runJob(page, job);
    expect(r.alignment.ok, `alignment should have caught a 50ms lane-mapping shift:\n${detail(r)}`).toBe(false);
  });

  test("reality: window containing a comp silence span matches /audio", async ({ page, request }) => {
    const v = await getView(request);
    // Arms itself when the fixture comp carries a comp-level silence seg (a redact
    // committed as a spacer tau). Creating one here would MUTATE the fixture — the
    // plan's hard rule — so until the fixture ships one, the silence layout stays
    // pinned by Gate 1's unit coverage (structural absence + join fades).
    const sil = v.segments.find((s) => s.type === "silence" && (s as { playable?: boolean }).playable !== false);
    test.skip(!sil, "fixture comp has no silence segs (see comment)");
    const s = sil!;
    const c0 = Math.max(0, s.outStart - 2);
    const c1 = s.outEnd + 2;
    const r = await runJob(page, realityJob(v, c0, c1));
    expect(r.ok, `reality silence-span verdict:\n${detail(r)}`).toBe(true);
  });
});
