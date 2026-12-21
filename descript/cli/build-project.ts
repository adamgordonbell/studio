#!/usr/bin/env tsx
/**
 * build-project.ts — Build a composition from a markdown draft.
 *
 * Usage:
 *   descript build <project-id-or-url> --draft <path> [--name <name>] [--dry-run] [--replace]
 *   descript build --draft <path>          # interactive picker
 *
 * This is a live edit — the composition is added directly to the project.
 * If you want safety, run `descript clone` first.
 *
 * The episode's data.toml: when the nearest data.toml above the draft has a `[descript]`
 * table (lib/episode/pointers.ts), the project may be left off (it is read from there), and
 * after the save the composition and its draft are written into that table, so `descript
 * check` holds the new composition to this draft with nothing to add by hand. A project the
 * table lists as retired is refused unless --allow-retired is passed.
 *
 * --discard-comp-edits: with --replace, rebuild even though the composition is frozen: it
 * holds edits made since its last build that a rebuild cannot reproduce (a cut in FST, an
 * edit-comp, an edit in the Descript app), or the project's log has no record of its build.
 * Those edits are lost. Without the flag build refuses and lists them (lib/episode/stage.ts).
 *
 * --replace: if a composition with the same name already exists, delete it
 * first (in the same applyEdits batch). Without it, addComposition errors on
 * name collision.
 *
 * --name defaults to the draft filename (e.g. `draft2.md` → "draft2"); pass
 * --name explicitly to override.
 *
 * --scene <camera>: on a video project, the track scene whose picture every card
 * shows (id, name, or a name fragment; ambiguous → the scenes are listed). Default:
 * the first scene carrying video — the same `pickVideoScene` pick set-video uses.
 *
 * --sequence <name>: where the project has two sequences over the same recordings (descript
 * add-sequence), the one the build matches against, snaps and labels with; the other is left
 * out. With --replace, the sequence the replaced composition plays is the default; otherwise a
 * project with such sequences needs the flag (lib/sequence-scope.ts). Otherwise ignored.
 *
 * --one-speaker: solo recording — match against every word, ignoring stray
 * diarization speakers (otherwise a line containing one can't place).
 *
 * Draft lines may end with a source-time anchor, `> Host: text {@12:34.5}`, naming
 * the take to use; the matcher tries the nearest occurrence around it first.
 * Lines without one match exactly as before.
 */

import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, resolveProjectId } from "./shared.js";
import { registerDraft } from "../lib/build/draft-registry.js";
import { loadEpisodePointers, pointersForDraft, recordComposition } from "../lib/episode/pointers.js";
import { compositionStage } from "../lib/episode/stage.js";
import { pullComposition } from "../lib/episode/comp-plays.js";
import { buildSegments, locateSegments } from "../lib/build/build-composition.js";
import { validateDraft, formatDraftViolations, draftWarnings, formatDraftWarnings } from "../lib/build/validate-draft.js";
import {
  computeBuildCompositionEdits,
  type EnergyLookup,
  type TrackEnergy,
  type LabelAnchors,
  type LabelAnchor,
  type RefineLoudCuts,
  type SpecProvenance,
} from "../lib/build/build-composition-edits.js";
import {
  buildEnergyMapFromFiles,
  buildHighResEnergyMap,
  computeRMSCachedByFile,
  HIGH_RES_HZ,
  type AudioFetcher,
  type EnergyMap,
} from "../lib/audio/audio-energy.js";
import { printAssemblySummary } from "../lib/build/assembly-verify.js";
import { NOTCH_LOUD_DB, NOTCH_GAIN_DB, NOTCH_REACH } from "../lib/notch-gate.js";
import { resolveSourceAudio, resolveTrackEnergyAsync, trackMeta } from "../lib/audio/resolve-energy.js";
import { resolveAll } from "../lib/coordinate-clock.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { ensureLabels } from "./ensure-labels.js";
import { localProjectId } from "../lib/project-local-id.js";
import { readTrackLabels, labelsDirFor } from "../lib/labels.js";
import { sceneClocks, seqToTrack, trackToSeq, requireClock, DIRECT_CLOCK } from "../lib/audio/track-clock.js";
import { asSeq, asTrack, later, type SeqT } from "../lib/clock-types.js";
import { outEnd, type Seg } from "../lib/coordinate-clock.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import type { BuildCompositionStats, MatchDebugInfo, Tau, ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { asTrackName, type TrackName } from "../lib/id-types.js";
import type { ScriptSegment } from "../lib/script.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

/**
 * Resolve the loud-edge cut round-up (refine-loud-cuts) options from CLI flags.
 * ON by default (validated on a real-interview test build); `--no-refine-loud-cuts` disables.
 * `--refine-loud-cuts=<s>` sets base REACH (default 0.35 = NOTCH_W); `--refine-loud`
 * = activation dB (only slide edges louder than this, default −40 = LOUD);
 * `--refine-gain` = target depth (dip this much quieter than the edge, default 10 =
 * NOTCH_GAIN); `--refine-reach-scale` couples reach to loudness (extra s per dB above
 * --refine-loud, default 0 = fixed). Extracted from the main flow so the default-on
 * behavior is unit-testable.
 */
export function resolveRefineOpts(options: Record<string, string>): RefineLoudCuts | undefined {
  if ("no-refine-loud-cuts" in options) return undefined;
  return {
    reach: options["refine-loud-cuts"] ? parseFloat(options["refine-loud-cuts"]) : NOTCH_REACH,
    loudDb: options["refine-loud"] ? parseFloat(options["refine-loud"]) : NOTCH_LOUD_DB,
    gainDb: options["refine-gain"] ? parseFloat(options["refine-gain"]) : NOTCH_GAIN_DB,
    reachScale: options["refine-reach-scale"] ? parseFloat(options["refine-reach-scale"]) : 0,
  };
}

/**
 * Silence threshold for boundary snapping. Unlike the trim-silence adaptive
 * threshold (p90×0.20, deliberately conservative), snapping needs to find the
 * *true* silence trough between words so an edge can't stop inside a decaying
 * word tail. We anchor low to the noise floor (gated WAVs sit near zero in
 * silence): threshold = max(p10×3, p90×fraction), fraction default 0.05.
 * Tunable via SNAP_FRACTION for quick experiments.
 */
function snapThreshold(rms: Float64Array): number {
  const nz: number[] = [];
  for (let i = 0; i < rms.length; i++) if (rms[i] > 0) nz.push(rms[i]);
  if (nz.length < 100) return 0.01;
  nz.sort((a, b) => a - b);
  const pct = (p: number) => nz[Math.min(nz.length - 1, Math.floor(nz.length * p))];
  const p10 = pct(0.1),
    p50 = pct(0.5),
    p90 = pct(0.9);
  const frac = process.env.SNAP_FRACTION ? parseFloat(process.env.SNAP_FRACTION) : 0.05;
  const thr = Math.max(p10 * 3, p90 * frac);
  const db = (x: number) => (20 * Math.log10(x + 1e-12)).toFixed(0);
  console.log(
    `   [snap] energy p10=${db(p10)}dB p50=${db(p50)}dB p90=${db(p90)}dB → threshold=${db(thr)}dB (frac=${frac})`,
  );
  return thr;
}

/** Attach a per-ref adaptive snap threshold to a raw energy map. */
function thresholdMap(emap: EnergyMap): EnergyLookup {
  const out: EnergyLookup = new Map();
  for (const [id, e] of emap) out.set(id, { rms: e.rms, hz: e.hz, threshold: snapThreshold(e.rms) });
  return out;
}

/**
 * Build per-speaker source energy for word-boundary snapping. Each project
 * track is matched to a source WAV (by filename prefix vs the speaker name, with
 * positional fallback) and reduced to per-track RMS + adaptive threshold. We
 * snap each kept edge on the kept word's OWN speaker track — in overlaps the
 * combined max-energy envelope never dips (the other speaker fills the gap), so
 * it offers no trough; the speaker's own track does. `othersBySpeaker` is the
 * max-energy of all OTHER tracks, used to stop an end-cut carrying into the
 * other speaker. Returns undefined if fewer than one track resolves to a WAV.
 * See docs/snap-cut-points.md. */
/**
 * Raw-clock RMS → sequence-clock RMS through a track's scene clock (lib/audio/track-clock.ts):
 * every sequence frame reads the raw frame the scene plays there, 0 where it plays nothing
 * (spacer / cut). Identity (no clock, or an identity layout) returns the array untouched, so
 * episodes whose tracks were never shifted build exactly as before. Needed since
 * `spread-crosstalk` runs BEFORE the first dump (process v2): a spread inserts silence
 * on both track scenes, so raw time ≠ sequence time from the first spread onward.
 */
function rmsToSequenceClock(rms: Float64Array, hz: number, segs: Seg[] | undefined): Float64Array {
  if (!segs) return rms;
  const identity = segs.every((g) => Math.abs(g.outStart - g.srcStart) <= 0.01 && g.speed === 1);
  if (identity) return rms;
  const seqLen = segs.reduce((m, g) => Math.max(m, outEnd(g)), 0);
  const out = new Float64Array(Math.ceil(seqLen * hz));
  for (let i = 0; i < out.length; i++) {
    const src = seqToTrack(segs, asSeq(i / hz));
    if (src == null) continue;
    const j = Math.floor(src * hz);
    if (j >= 0 && j < rms.length) out[i] = rms[j];
  }
  return out;
}

/** The local source WAV for a track: by the track name's first three letters, else by index. */
function sourceForTrack(sources: string[], name: string, idx: number): string | undefined {
  const key = name.slice(0, 3);
  return sources.find((w) => path.basename(w).toLowerCase().startsWith(key)) ?? sources[idx];
}

type SnapTrack = { speakerId: string; name: string; rms: Float64Array; threshold: number };

function buildTrackSnap(project: ResolvedProject, sources: string[], clocks?: Map<TrackName, Seg[]>): TrackEnergy | undefined {
  if (sources.length === 0) return undefined;
  const tracks: SnapTrack[] = [];
  project.tracks.forEach((t, idx) => {
    const speakerId = t.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
    if (!speakerId) return;
    // voiceMap.byId maps voice id | speakerId → display name.
    const name = asTrackName((project.voiceMap.byId.get(speakerId) ?? `track${idx}`).toLowerCase());
    const wav = sourceForTrack(sources, name, idx);
    if (!wav) return;
    const raw = computeRMSCachedByFile(wav);
    const rms = rmsToSequenceClock(raw, HIGH_RES_HZ, clocks?.get(name));
    tracks.push({ speakerId, name, rms, threshold: snapThreshold(raw) });
    console.log(`   [snap] per-track ${name} ← ${path.basename(wav)}`);
  });
  return trackSnapOf(tracks);
}

/** Per-track energy with no local source files: each track's own audio pulled from Descript
 *  (cached on disk, the same pull the lint makes). Without this a build from Descript's audio
 *  had only the COMBINED signal, so every step that judges an edge on the kept speaker's own
 *  track (the per-track placement, the trailing-silence walk, the retreat and the slide)
 *  was skipped, and the cuts it left loud came back as lint rows. */
async function fetchTrackSnap(project: ResolvedProject, fetcher: AudioFetcher, clocks?: Map<TrackName, Seg[]>): Promise<TrackEnergy | undefined> {
  const tracks: SnapTrack[] = [];
  for (const t of await resolveTrackEnergyAsync(project, { fetcher })) {
    tracks.push({ speakerId: t.speakerId, name: t.name, rms: rmsToSequenceClock(t.rms, HIGH_RES_HZ, clocks?.get(t.name)), threshold: t.threshold });
    console.log(`   [snap] per-track ${t.name} ← Descript audio`);
  }
  return trackSnapOf(tracks);
}

function trackSnapOf(tracks: SnapTrack[]): TrackEnergy | undefined {
  if (tracks.length === 0) return undefined;

  const bySpeaker: TrackEnergy["bySpeaker"] = new Map();
  const othersBySpeaker: TrackEnergy["othersBySpeaker"] = new Map();
  for (const t of tracks) {
    bySpeaker.set(t.speakerId, { rms: t.rms, hz: HIGH_RES_HZ, threshold: t.threshold });
    const others = tracks.filter((o) => o !== t);
    if (others.length > 0) {
      const len = Math.max(...others.map((o) => o.rms.length));
      const combined = new Float64Array(len);
      for (const o of others) for (let i = 0; i < o.rms.length; i++) if (o.rms[i] > combined[i]) combined[i] = o.rms[i];
      othersBySpeaker.set(t.speakerId, {
        rms: combined,
        hz: HIGH_RES_HZ,
        threshold: Math.min(...others.map((o) => o.threshold)),
      });
    }
  }
  return { bySpeaker, othersBySpeaker };
}

// resolveSourceAudio now lives in lib/audio/resolve-energy.ts (shared with the
// seams command and any other energy-resolving caller).

/** `--speakers "narrator:Host,host:Host,guest:Guest"` → draft speaker (lowercased) → voice name. */
export function parseSpeakersOpt(speakersOpt: string | undefined): Map<string, string> | undefined {
  if (!speakersOpt) return undefined;
  const speakerOverrides = new Map<string, string>();
  for (const pair of speakersOpt.split(",")) {
    const [draftName, voiceName] = pair.split(":");
    if (draftName && voiceName) speakerOverrides.set(draftName.trim().toLowerCase(), voiceName.trim());
  }
  return speakerOverrides;
}

/** Inputs to planBuild: the loaded project, the parsed draft, and the build's flags. */
export interface PlanBuildArgs {
  project: ResolvedProject;
  projectId: string;
  jwt: string;
  segments: ScriptSegment[];
  /** The composition name the addComposition edit carries. */
  name: string;
  speakerOverrides?: Map<string, string>;
  locate: { skipNarration?: boolean; cascadeDebug?: boolean; oneSpeaker?: boolean };
  sourceAudio?: string;
  refine?: RefineLoudCuts;
  scene?: string;
  noLabel?: boolean;
  /** Runs after matching, before source energy is read (build: the labeling pre-step). */
  beforeEnergy?: (sources: string[]) => Promise<void>;
}

/**
 * The build up to the edits, saving nothing: match every draft segment (locateSegments), read source
 * energy + labeling anchors for edge placement, and compute the addComposition edit. `build` saves
 * it; `swap` takes one line's specs out of it (by `provenance`) and splices them into an existing
 * comp — the same matcher and the same edges a rebuild would produce.
 */
export async function planBuild(
  args: PlanBuildArgs,
): Promise<{ located: Awaited<ReturnType<typeof locateSegments>>; edits: Edit[]; provenance: SpecProvenance }> {
  const { project, projectId, jwt } = args;
  const provenance: SpecProvenance = new Map();
  console.log("\n3. Locating segments...");
  const located = await locateSegments(
    args.segments,
    project.sequences,
    project.tracks,
    project.compositions,
    project.voiceMap,
    args.speakerOverrides,
    args.locate,
  );

  // Boundary snapping needs a high-res source energy map for every matched
  // mediaRef (composite/combined-sequence refs are resolved to their underlying
  // tracks and combined by max-energy — silence = all tracks quiet). Resolve it
  // in priority order:
  //   1. local source WAVs (the files we uploaded to Descript — normally still
  //      on the Drive mount), max-combined per matched ref. Fastest, no network.
  //   2. pull the same audio back down from Descript (one network hop) when no
  //      local source is configured.
  // With energy, edges snap to real silence troughs; with neither source the
  // build degrades per-ref to alignment-only (contiguous) joins.
  const refIds = new Set<string>();
  for (const m of located.segmentMatches.values()) if (m.mediaRefId) refIds.add(m.mediaRefId);

  let snap: EnergyLookup | undefined;
  let trackSnap: TrackEnergy | undefined;
  const sources = resolveSourceAudio(args.sourceAudio, projectId);

  await args.beforeEnergy?.(sources);

  // CLOCK ASSUMPTION (load-bearing): the whole snap/label placement below reads
  // per-track RAW data (WAV RMS, .labels/ anchors) against SEQUENCE-clock word
  // offsets and writes label starts as sequence-ref tau offsets. That identity
  // holds only while every track scene is identity/length-preserving (audio at
  // offset 0; cuts as length-preserving spacers — what import and redact
  // produce). A shifted clip, shortening cut, or speed change on a TRACK scene
  // breaks it and the build would place cuts at wrong instants — so check, and
  // refuse to build silently wrong. (see lib/audio/track-clock.ts)
  let clocks: Map<TrackName, Seg[]> | undefined;
  {
    const drifted: string[] = [];
    project.tracks.forEach((t, idx) => {
      const meta = trackMeta(project, t, idx);
      for (const slot of resolveAll(t.scene.timeline?.superTau?.taus ?? [])) {
        if (slot.kind !== "audio") continue;
        if (Math.abs(slot.seg.outStart - slot.seg.srcStart) > 0.01 || slot.seg.speed !== 1) {
          drifted.push(
            `${meta?.name ?? `track${idx}`}: clip src [${slot.seg.srcStart.toFixed(2)}, ${slot.seg.srcEnd.toFixed(2)}] plays at ${slot.seg.outStart.toFixed(2)} (speed ${slot.seg.speed})`,
          );
        }
      }
    });
    if (drifted.length > 0) {
      // Not identity (a spread-crosstalk / shifted clip): translate every raw-clock
      // input (per-track RMS, combined-from-files RMS, label anchors) through the
      // scene clocks below instead of refusing. Per-track WORDS already go through
      // the taus (remapToSequenceTime in build-composition.ts).
      clocks = sceneClocks(project);
      console.log(
        `\n   [clock] ${drifted.length} shifted track clip(s) (spread / edited scene) — raw-clock energy + labels translated through the scene clocks; e.g. ${drifted[0]}`,
      );
    }
  }

  if (sources.length > 0) {
    console.log(`\n   [snap] source energy from ${sources.length} local file(s):`);
    for (const f of sources) console.log(`     ${f}`);
    const emap: EnergyMap = new Map();
    if (clocks) {
      // Combined-from-files energy on the SEQUENCE clock: each file through its own
      // track's clock, then max-combined (what buildEnergyMapFromFiles does on raw).
      const arrays: Float64Array[] = [];
      project.tracks.forEach((t, idx) => {
        const meta = trackMeta(project, t, idx);
        const wav = meta ? sourceForTrack(sources, meta.name, idx) : undefined;
        if (!meta || !wav) return;
        arrays.push(rmsToSequenceClock(computeRMSCachedByFile(wav), HIGH_RES_HZ, clocks.get(meta.name)));
      });
      const len = Math.max(0, ...arrays.map((a) => a.length));
      const combined = new Float64Array(len);
      for (const a of arrays) for (let i = 0; i < a.length; i++) if (a[i] > combined[i]) combined[i] = a[i];
      for (const id of refIds) emap.set(id, { rms: combined, hz: HIGH_RES_HZ });
    } else {
      for (const id of refIds) for (const [k, v] of buildEnergyMapFromFiles(id, sources)) emap.set(k, v);
    }
    snap = thresholdMap(emap);
    // Per-track snap (word boundaries on the kept speaker's own track). Falls
    // back to the combined `snap` per-edge when a word's speaker has no track.
    trackSnap = buildTrackSnap(project, sources, clocks);
  } else if (refIds.size > 0) {
    console.log(`\n   [snap] no local source audio — pulling ${refIds.size} ref(s) from Descript`);
    const fetchAudio: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);
    const taus = [...refIds].map((id) => ({ audioSegment: { mediaRefId: id } }) as Tau);
    const emap = await buildHighResEnergyMap(project, taus, fetchAudio);
    snap = thresholdMap(emap);
    trackSnap = await fetchTrackSnap(project, fetchAudio, clocks);
    // New ground for the slide (it never ran without per-track energy), so it starts out
    // text-preserving here; with local source files it keeps its validated behaviour.
    if (args.refine) args.refine = { ...args.refine, keepText: true };
  }
  if (!snap || snap.size === 0) {
    console.log("\n   [snap] no source energy available — boundaries fall back to alignment-only (contiguous) joins");
  }

  // Per-speaker labeling anchors (the producer's floor-walked word edges). snapTaus
  // places each cut at these instead of re-walking RMS; the RMS snap above remains
  // the fallback for any word the tiler couldn't anchor / a track with no labeling.
  const labelAnchors: LabelAnchors = new Map();
  if (!args.noLabel) {
    project.tracks.forEach((t, idx) => {
      const meta = trackMeta(project, t, idx);
      if (!meta) return;
      const labels = readTrackLabels(meta.name, labelsDirFor(localProjectId(project.doc)));
      if (!labels) return;
      // The tiling is complete (word | silence | noise), so the run after a word
      // extends exactly to the next word's onset — that span is the word's `tail`
      // (the trailing silence a content-cut end carries; see carryTrailingSilence).
      const timelineEnd = labels.reduce((m, l) => later(m, l.end), asTrack(0));
      const clock = clocks ? requireClock(clocks, meta.name, "build label anchors") : DIRECT_CLOCK;
      const words = labels
        .filter((l) => l.kind === "word")
        .map((l) => ({
          s: trackToSeq(clock, l.start),
          e: trackToSeq(clock, l.end),
        }))
        .filter((w): w is { s: SeqT; e: SeqT } => w.s != null && w.e != null && w.e > w.s)
        .sort((a, b) => a.s - b.s)
        .map((w, i, arr): LabelAnchor => {
          const tail = i + 1 < arr.length ? arr[i + 1].s : (trackToSeq(clock, timelineEnd) ?? w.e);
          return tail > w.e ? { ...w, tail } : w;
        });
      if (words.length) labelAnchors.set(meta.speakerId, words);
    });
    if (labelAnchors.size)
      console.log(`\n   [label] cut placement from labeling anchors for ${labelAnchors.size} track(s)`);
  }

  // Compute edits up front (pure, no API) so we can count what will actually be
  // emitted — including silent text-only taus — and report it before saving.
  const edits = computeBuildCompositionEdits(
    args.segments, located, project, args.name, snap, trackSnap, labelAnchors, args.refine, args.scene, provenance,
  );
  return { located, edits, provenance };
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), [
    "draft",
    "name",
    "sequence",
    "speakers",
    "limit",
    "source-audio",
    "report",
    "refine-loud-cuts",
    "refine-loud",
    "refine-gain",
    "refine-reach-scale",
    "scene",
  ]);

  const dryRun = "dry-run" in options;
  const force = "force" in options;
  const replace = "replace" in options;
  const skipNarration = "skip-narration" in options;
  const oneSpeaker = "one-speaker" in options;
  const cascadeDebug = "cascade-debug" in options;
  const noLabel = "no-label" in options;
  const withSegments = "segments" in options; // also run the LLM logical-segment pass in the label pre-step
  // Loud-edge cut round-up (refine-loud-cuts) — ON by default; see resolveRefineOpts.
  const refine = resolveRefineOpts(options);
  const limit = options.limit ? parseInt(options.limit, 10) : undefined;
  // A relative --draft is read from where the command was typed (the wrapper has cd'd here);
  // one that only exists relative to this folder still works, as it always did.
  const typedFrom = options.draft && !path.isAbsolute(options.draft) ? path.resolve(process.env.STUDIO_CWD || process.cwd(), options.draft) : null;
  const draft = typedFrom && fs.existsSync(typedFrom) ? typedFrom : options.draft;
  // Default name comes from the draft filename (e.g. draft2.md → "draft2").
  // Explicit --name always wins. "composition" is no longer a default — it
  // collided across iterations and gave every project the same name.
  const draftBasename = draft ? path.basename(draft, path.extname(draft)) : null;
  const name = options.name || draftBasename || "composition";
  const speakersOpt = options.speakers; // e.g. "narrator:Host,host:Host,guest:Guest"

  if (!draft) {
    console.error("Usage: descript build <project> --draft <path> [--name <name>] [--scene <camera>] [--dry-run]");
    console.error("");
    console.error("Build a composition from a markdown draft (live edit).");
    console.error("The draft is validated first (CriticMarkup / collapsed speaker turns);");
    console.error("--skip-draft-validation bypasses that guard (not recommended).");
    process.exit(1);
  }

  // The episode's data.toml (the nearest one above the draft), when it has a [descript] table:
  // it names the project to build in when none is given, and gets the pairing written back.
  const episode = pointersForDraft(draft);
  let input = positional[0] || null;
  if (!input && episode) {
    input = episode.projectId;
    console.log(`Project from ${episode.dataToml}: ${input}`);
  }

  // 0. Pre-flight draft validation — runs BEFORE auth/fetch so a malformed
  // draft (CriticMarkup review annotations, collapsed speaker turns) fails fast
  // and offline. Never touches the network; the bad draft never reaches
  // Descript. Escape hatch: --skip-draft-validation (off by default).
  const markdown = fs.readFileSync(draft, "utf-8");
  if ("skip-draft-validation" in options) {
    console.warn("⚠️  --skip-draft-validation: pre-flight draft checks bypassed");
  } else {
    const violations = validateDraft(markdown);
    if (violations.length > 0) {
      console.error(formatDraftViolations(violations, draft));
      process.exit(1);
    }
    const warned = formatDraftWarnings(draftWarnings(markdown), draft);
    if (warned) console.warn(warned);
  }

  // 1. Auth + resolve project ID
  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun, force });
  const retired = episode?.retired.find((r) => r.projectId === projectId);
  if (retired && !("allow-retired" in options)) {
    console.error(`\n${episode!.dataToml} lists this project as retired${retired.note ? ` (${retired.note})` : ""}.`);
    console.error(`The episode's current project is ${episode!.projectId}. Build there, or pass --allow-retired to build here anyway.`);
    process.exit(1);
  }

  // 2. Load project via ProjectStore
  const store = new ProjectStore(jwt);
  console.log("\n2. Fetching project...");
  // share: true — build emits only addComposition/deleteComposition (immer-safe). Fast commit.
  const { project: loaded, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}"`);
  // Sequence twins (lib/sequence-twins.ts): over two sequences that play the same recordings the
  // build matches, snaps and labels within ONE — --sequence, else the sequence the composition it
  // replaces plays; neither refuses. No twins: no scope, as before.
  let scope;
  try {
    scope = resolveSequenceScope(loaded, { sequence: options.sequence, composition: replace ? name : undefined });
  } catch (e) {
    store.discard(projectId);
    throw e;
  }
  const project = scopedProject(loaded, scope);
  if (scope) console.log(`   Sequence: ${describeScope(loaded, scope)} (sequences over the same recordings left out)`);

  // 3. Parse draft and locate segments (markdown loaded + validated in step 0)
  let segments = buildSegments(markdown);

  if (limit) {
    // Keep headings/narration up to the Nth quote, then truncate
    let quotesSeen = 0;
    const truncIdx = segments.findIndex((s) => {
      if (s.type === "speech" && s.speaker) quotesSeen++;
      return quotesSeen > limit;
    });
    if (truncIdx > 0) {
      segments = segments.slice(0, truncIdx);
      console.log(`   --limit ${limit}: truncated to ${segments.length} segments`);
    }
  }

  const quoteCount = segments.filter((s) => s.type === "speech" && !!s.speaker).length;
  if (quoteCount === 0) {
    store.discard(projectId);
    throw new Error("No quotes found in draft (expected > Speaker: text format)");
  }

  const speakerOverrides = parseSpeakersOpt(speakersOpt);

  const { located, edits } = await planBuild({
    project,
    projectId,
    jwt,
    segments,
    name,
    speakerOverrides,
    locate: { skipNarration, cascadeDebug, oneSpeaker },
    sourceAudio: options["source-audio"],
    refine,
    scene: options.scene,
    noLabel,
    // Pre-step: ensure the per-track LABELING files exist/fresh in .labels/ (the
    // files FST, the lints, and — as the arc lands — build itself read). Cheap on
    // repeat builds (freshness guard) and non-fatal: a labeling failure must not
    // sink a build. Skip with --no-label or on --dry-run (keep dry-run offline).
    beforeEnergy:
      noLabel || dryRun
        ? undefined
        : async (sources) => {
            try {
              const fetcher: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);
              const lab = await ensureLabels(project, { sources, fetcher, force, segments: withSegments, projectId });
              console.log(
                `\n   [label] ${lab.written.length} track labeling file(s) current` +
                  (lab.retiled.length ? ` (${lab.retiled.length} re-tiled)` : "") +
                  (lab.segmented.length ? `; ${lab.segmented.length} segmented` : "") +
                  (lab.skipped.length ? `; skipped ${lab.skipped.join(", ")}` : ""),
              );
            } catch (e) {
              console.log(`\n   [label] skipped — ${(e as Error).message}`);
            }
          },
  });
  if (refine)
    console.log(
      `   --refine-loud-cuts: sliding loud (>${refine.loudDb}dB) cut edges to nearest breath dip within ${refine.reach}s (gain ≥${refine.gainDb}dB, reach-scale ${refine.reachScale})`,
    );
  located.stats.textOnlyTaus = countTextOnlySpecs(edits);
  if (options.report) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(options.report, JSON.stringify(located.stats.report ?? [], null, 1));
    console.log(`   Build report: ${options.report} (${located.stats.report?.length ?? 0} segments)`);
    if (located.stats.assembly) {
      const assemblyPath = options.report.replace(/\.json$/i, "") + "-assembly.json";
      writeFileSync(assemblyPath, JSON.stringify(located.stats.assembly, null, 1));
      console.log(`   Assembly report: ${assemblyPath} (${located.stats.assembly.findings.length} findings)`);
    }
  }

  printStats(located.stats);
  if (located.stats.assembly) printAssemblySummary(located.stats.assembly);

  if (dryRun) {
    // Include individual match details for testing
    const matches: MatchDebugInfo[] = [];
    for (const seg of segments) {
      const matchInfo = located.segmentMatches.get(seg);
      matches.push({
        type: seg.type,
        speaker: matchInfo ? seg.speaker || null : null,
        text: seg.text,
        scriptClip: matchInfo?.scriptClip || false,
        match: matchInfo?.match
          ? {
              startTime: matchInfo.match.startTime,
              endTime: matchInfo.match.endTime,
              confidence: matchInfo.match.confidence,
              llmSegments: matchInfo.match.llmSegments || undefined,
              mediaRefId: matchInfo.mediaRefId,
            }
          : null,
      });
    }
    store.discard(projectId);
    console.log("\n--dry-run: no changes applied");
    return;
  }

  if ((located.stats.matched ?? 0) === 0) {
    store.discard(projectId);
    console.log("\nNo matches — nothing to save.");
    return;
  }

  // 4. Apply edits (computed above)
  console.log("\n4. Applying edits...");
  const existing = loaded.compositions.find((c) => c.composition.name === name); // by name over the whole project, the scope aside
  if (existing) {
    if (!replace) {
      store.discard(projectId);
      throw new Error(
        `Composition "${name}" already exists. Pass --replace to delete it first, or use a different --name.`,
      );
    }
    // A frozen composition holds work a rebuild cannot give back (lib/episode/stage.ts reads
    // that from the project's commit log): say what would be lost and stop, unless told to
    // throw it away. The same goes for one the log says nothing about.
    if (!("discard-comp-edits" in options)) {
      const { commits, partial } = await store.commitLog(projectId);
      const stage = compositionStage(commits, name, { partial });
      if (stage.state !== "rebuildable") {
        store.discard(projectId);
        const lost = stage.state === "frozen" ? stage.blocking.map((b) => `  ${b.at ? b.at.slice(0, 16).replace("T", " ") : "?"}  ${b.what}`) : [];
        throw new Error(
          (stage.state === "frozen"
            ? `Composition "${name}" is frozen: a rebuild would lose ${lost.length} edit(s) made since it was built.\n${lost.slice(0, 20).join("\n")}${lost.length > 20 ? `\n  … and ${lost.length - 20} more` : ""}\n`
            : `Composition "${name}": ${stage.reason}, so nothing says a rebuild is safe.\n`) +
            `To keep the composition: edit it in place, and \`descript pull\` makes the draft follow it.\n` +
            `To try the draft without touching it: build under another --name.\n` +
            `To rebuild from the draft anyway, pass --discard-comp-edits.`,
        );
      }
      if (stage.rerun.length) console.log(`   --replace: passes run on "${name}" since its last build, to run again after this one: ${stage.rerun.join(", ")}`);
    }
    console.log(`   --replace: deleting existing "${name}" (${existing.taus.length} taus)`);
    edits.unshift({ type: "deleteComposition", compositionName: name });
  }
  const result = applyEdits(project, edits, { share: true });

  // 5. Save via ProjectStore (validates internally)
  console.log(`\n5. Saving live edit...`);
  console.log(`Project: ${projectInfo.name}`);
  await store.save(projectId, result, { force, note: { ops: ["build"] } });
  // Record the pairing: this draft is what the composition is held to from here on
  // (the comp-draft-missing lint).
  registerDraft(projectId, name, draft);
  // …and in the episode's data.toml, which is what `descript check` reads.
  if (episode) {
    const did = recordComposition(episode.dataToml, projectId, name, draft);
    console.log(
      did === "other-project"
        ? `   ${episode.dataToml} names another project (${episode.projectId}): "${name}" not recorded there`
        : `   ${episode.dataToml}: composition "${name}" ↔ ${path.relative(episode.episodeDir, path.resolve(draft))} (${did})`,
    );
    if (did !== "other-project") {
      // The build plays a few short words the draft cut (its [BRIDGE] words: cutting a
      // fraction of a second of speech between two kept pieces sounds worse than the word).
      // Write them into the draft, so the draft says exactly what was built and
      // `descript check` holds with no exceptions. Safe to do here and only here: a
      // composition cut by hand is frozen and never comes back through build (the refusal
      // above), so a word you removed by ear is never put back by this.
      let bridged = 0;
      try {
        const ep = loadEpisodePointers(episode.dataToml);
        const pair = ep.compositions.find((c) => c.name === name);
        if (pair) {
          const pulled = pullComposition(result.doc, ep.sequenceName, name, fs.readFileSync(pair.transcript, "utf8"), fs.readFileSync(pair.draft, "utf8"));
          bridged = pulled.changes.length;
          if (bridged) {
            fs.writeFileSync(pair.draft, pulled.draft);
            console.log(`   draft: ${bridged} line(s) updated with the words the build plays through`);
            for (const c of pulled.changes) console.log(`     line ${c.line}: ${c.after.join(" | ").slice(0, 150)}`);
          }
        }
      } catch (e) {
        console.warn(`   (draft not updated with the build's played-through words: ${(e as Error).message})`);
      }
    }
  }

  const url = `https://web.descript.com/${projectId}`;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: ${url}`);
}

/** Count silent text-only taus the build will emit (specs with no audio, just text). */
function countTextOnlySpecs(edits: Edit[]): number {
  let n = 0;
  for (const e of edits) {
    if (e.type !== "addComposition") continue;
    for (const s of e.specs) {
      if (!s.mediaRefId && (s.text ?? "").trim().length > 0) n++;
    }
  }
  return n;
}

export function printStats(stats: BuildCompositionStats): void {
  // `matched` is tallied at locate time, BEFORE overlap reconcile nulls some
  // matches — so on its own it overcounts. Reconcile every quote into exactly
  // one bucket so the numbers sum to the total and nothing hides:
  //   withAudio = matched − dropped   (dropped were matched, then removed)
  //   silent    = textOnlyTaus        (matcher returned NONE → text, no audio)
  //   dropped   = cross-talk-nested removed entirely
  //   missed    = no placeable passage at all
  const r = stats.overlapReconcile;
  // --skip-narration leaves narration as text-only taus on purpose (voiced
  // afterwards by `descript add-narration`); they are not silent quotes.
  const deferred = stats.matchPaths?.["skip-narration"] ?? 0;
  const silent = Math.max(0, (stats.textOnlyTaus ?? 0) - deferred);
  const dropped = r.droppedNested;
  const withAudio = Math.max(0, stats.matched - dropped);
  const noAudio = silent + dropped + stats.missed;

  console.log(`\nQuotes: ${stats.totalQuotes} total`);
  console.log(`  ✓ ${withAudio} placed with audio`);
  if (silent > 0)
    console.log(`  ⚠ ${silent} SILENT text — matcher returned NONE (audio may still exist; grep "[SCRIPT]")`);
  if (dropped > 0) console.log(`  ⚠ ${dropped} DROPPED — overlap reconcile removed them entirely`);
  if (stats.missed > 0) console.log(`  ✗ ${stats.missed} missed — no placeable passage`);
  if (stats.lowConfidence > 0) console.log(`  ~ ${stats.lowConfidence} low confidence (placed, but uncertain)`);
  if (r.flaggedSameSpeaker > 0)
    console.log(`  ⚑ ${r.flaggedSameSpeaker} flagged same-speaker-nested (kept — needs review)`);
  if (r.trimmedPartial > 0) console.log(`  ↹ ${r.trimmedPartial} trimmed at partial overlap (kept)`);

  if (stats.narrationCount > 0) {
    console.log(
      `Narration: ${stats.narrationCount} segments, ${stats.narrationMatched ?? 0} matched, ${stats.narrationMissed ?? 0} missed` +
        (deferred > 0 ? `, ${deferred} deferred (--skip-narration → descript add-narration)` : ""),
    );
  }
  console.log(`Headings: ${stats.headingCount} markers`);

  if (noAudio > 0) {
    const pct = ((noAudio / stats.totalQuotes) * 100).toFixed(1);
    console.log(
      `\n⚠️  ${noAudio}/${stats.totalQuotes} lines (${pct}%) got NO audio. "matched" above is pre-reconcile — don't read it as success.`,
    );
    console.log(`    Inspect: descript info <project>  ·  grep "[SCRIPT]" / "[RECONCILE]" in the log above.`);
  } else {
    console.log(`\n✅ Every line placed with audio.`);
  }
}

// Only run the CLI when executed directly — guard so the module can be imported
// (e.g. to reuse printStats) without kicking off a build.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // 5-minute timeout — don't sit around if something hangs
  const TIMEOUT_MS = 5 * 60 * 1000;
  const timer = setTimeout(() => {
    console.error("Fatal: build timed out after 3 minutes");
    process.exit(2);
  }, TIMEOUT_MS);
  timer.unref();

  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
