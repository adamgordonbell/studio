/**
 * plan-build.ts — the build up to its edits, saving nothing.
 *
 * In: a loaded project, a parsed draft and the build's flags. Out: every line's outcome, the
 * addComposition edit, and which clips play which line. `build` saves it; `swap` takes one line's
 * clips out of it.
 */

import { locateSegments } from "../lib/build/build-composition.js";
import { computeBuildCompositionEdits } from "../lib/build/build-composition-edits.js";
import type { RefineLoudCuts } from "../lib/build/edge-inputs.js";
import { type SpecProvenance } from "../lib/build/clip-words.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { routeOf } from "../lib/build/line-outcome.js";
import { NOTCH_LOUD_DB, NOTCH_GAIN_DB, NOTCH_REACH } from "../lib/notch-gate.js";
import { seedSourceAudio } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio, assetAudioIdentity } from "../lib/descript-api.js";
import type { ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import type { ScriptSegment } from "../lib/script.js";
import { stageTimes } from "../lib/build/stage-times.js";
import { readEdgeSources } from "./edge-sources.js";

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
  locate: {
    skipNarration?: boolean;
    cascadeDebug?: boolean;
    oneSpeaker?: boolean;
    /** Ask the LLM tier about lines the free steps can't place (`--llm-match`). */
    llmMatch?: boolean;
  };
  /** Local files the project was made from: `--source-audio`, or the episode's `source_audio`. */
  sourceAudio?: string | string[];
  /** The files come from the episode's data.toml, not this command line: a stale one is reported, not fatal. */
  sourceAudioLenient?: boolean;
  /** Told how many files were put in place of downloads. */
  onSourceAudio?: (seeded: number) => void;
  refine?: RefineLoudCuts;
  scene?: string;
  noLabel?: boolean;
  /** Runs after matching, before source energy is read (build: the labeling pre-step). */
  beforeEnergy?: () => Promise<void>;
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
  const times = stageTimes();
  console.log("\n3. Locating segments...");
  const { llmMatch, ...locate } = args.locate;
  const llm = llmMatch ? await import("../lib/build/llm-match.js") : undefined; // the API client loads only here
  const located = await locateSegments(
    args.segments,
    project.sequences,
    project.tracks,
    project.compositions,
    project.voiceMap,
    args.speakerOverrides,
    { ...locate, findPassages: llm?.findPassagesByLlm, stageDone: times.done },
  );
  if (llm) {
    const { hits, misses } = llm.flushLLMCacheStats();
    if (hits + misses > 0) console.log(`   LLM cache: ${hits}/${hits + misses} hits`);
  }

  // Boundary snapping needs a high-res energy map for every matched mediaRef (a combined
  // sequence ref resolves to its tracks, combined by max: silence = every track quiet), and
  // each speaker's own track. Both come through the fetcher, which returns an asset's slot in
  // the audio cache: a download, or the uploaded file itself when `--source-audio` named it.
  // With no audio at all the build degrades per-ref to alignment-only (contiguous) joins.
  const refIds = new Set<string>();
  for (const o of located.outcomes.values()) {
    const route = routeOf(o);
    if (route) refIds.add(route.mediaRefId);
  }

  args.onSourceAudio?.(await seedSourceAudio(project, args.sourceAudio, (g) => assetAudioIdentity(jwt, projectId, g), { lenient: args.sourceAudioLenient }));
  const fetchAudio: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);

  await args.beforeEnergy?.();
  times.done("source files + labels");

  const sources = await readEdgeSources(project, refIds, fetchAudio, { noLabel: args.noLabel });
  times.done("levels + tiles");

  // Compute edits up front (pure, no API) so we can count what will actually be
  // emitted — including silent text-only taus — and report it before saving.
  const edits = computeBuildCompositionEdits(args.segments, located, project, args.name, {
    edges: { ...sources, refine: args.refine },
    scene: args.scene,
    provenance,
  });
  times.done("clips");
  console.error(`   [time] ${times.line()}`);
  return { located, edits, provenance };
}
