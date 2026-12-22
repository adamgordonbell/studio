/**
 * plan-build.ts — the build up to its edits, saving nothing.
 *
 * In: a loaded project, a parsed draft and the build's flags. Out: a `BuildPlan`: every line's
 * outcome, the addComposition edit and its clips, each with the lines it plays. Two steps: all that is
 * read (`gatherBuild`), then the plan, which is a function of it (`planBuild`).
 */

import { locateSegments } from "../lib/build/build-composition.js";
import { buildComposition, type BuiltComposition } from "../lib/build/build-composition-edits.js";
import type { RecordingSound, RefineLoudCuts } from "../lib/build/edge-inputs.js";
import { routeOf } from "../lib/build/line-outcome.js";
import { NOTCH_LOUD_DB, NOTCH_GAIN_DB, NOTCH_REACH } from "../lib/notch-gate.js";
import { seedSourceAudio } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio, assetAudioIdentity } from "../lib/descript-api.js";
import type { BuildCompositionStats, LocateResult, ResolvedProject } from "../lib/types.js";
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

/** What to read for a build: the loaded project, the parsed draft, and the flags that say how. */
export interface GatherArgs {
  project: ResolvedProject;
  projectId: string;
  jwt: string;
  segments: ScriptSegment[];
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
  noLabel?: boolean;
  /** Runs after matching, before the tiles are read: makes the track labels current. */
  label?: () => Promise<void>;
}

/** All a plan is worked out from. */
export interface BuildInputs {
  project: ResolvedProject;
  segments: ScriptSegment[];
  /** Where each line was found (locateSegments). */
  located: LocateResult;
  /** The sound and tiles of each recording a line was looked for in. */
  recordings: ReadonlyMap<string, RecordingSound>;
}

/** How to write it: the flags that change the composition and read nothing. */
export interface PlanOptions {
  name: string;
  refine?: RefineLoudCuts;
  scene?: string;
}

export interface BuildPlan extends Pick<BuiltComposition, "edit" | "clips"> {
  located: LocateResult;
  /** The matcher's counts, with the ones only the clips can give. */
  stats: BuildCompositionStats;
}

/**
 * Everything a build reads: the draft's lines matched to the tape, then the level and the tiles of
 * the recordings they are in. The matching comes first because it says which those are. Network,
 * audio cache and label files are touched here and nowhere after.
 */
async function gatherBuild(args: GatherArgs, stageDone: (stage: string) => void): Promise<{ inputs: BuildInputs; seeded: number }> {
  const { project, projectId, jwt, segments } = args;
  console.log("\n3. Locating segments...");
  const { llmMatch, ...locate } = args.locate;
  const llm = llmMatch ? await import("../lib/build/llm-match.js") : undefined; // the API client loads only here
  const located = await locateSegments(segments, project.sequences, project.tracks, project.compositions, project.voiceMap, args.speakerOverrides, {
    ...locate,
    findPassages: llm?.findPassagesByLlm,
    stageDone,
  });
  if (llm) {
    const { hits, misses } = llm.flushLLMCacheStats();
    if (hits + misses > 0) console.log(`   LLM cache: ${hits}/${hits + misses} hits`);
  }

  // The level of every matched recording (a sequence is its tracks, by max: silence = every track
  // quiet) and of each of its tracks. Both come through the fetcher, which returns an asset's slot in
  // the audio cache: a download, or the uploaded file itself when `--source-audio` named it.
  // With no audio at all the build degrades per recording to the transcript's times.
  const refIds = new Set([...located.outcomes.values()].flatMap((o) => routeOf(o)?.mediaRefId ?? []));
  const seeded = await seedSourceAudio(project, args.sourceAudio, (g) => assetAudioIdentity(jwt, projectId, g), { lenient: args.sourceAudioLenient });
  await args.label?.();
  stageDone("source files + labels");

  const recordings = await readEdgeSources(project, refIds, (g) => downloadMediaAudio(jwt, projectId, g), { noLabel: args.noLabel });
  stageDone("levels + tiles");
  return { inputs: { project, segments, located, recordings }, seeded };
}

/** The composition the inputs give. Pure: reads and writes nothing, and leaves the inputs as they are. */
export function planBuild({ project, segments, located, recordings }: BuildInputs, { name, refine, scene }: PlanOptions): BuildPlan {
  const { edit, clips, assembly } = buildComposition(segments, located, project, name, { edges: { recordings, refine }, scene });
  const textOnlyTaus = clips.filter((c) => c.kind === "text" && c.text.trim() !== "").length;
  return { located, edit, clips, stats: { ...located.stats, textOnlyTaus, assembly } };
}

/**
 * The build up to its save: read, then plan. `build` saves the plan's edit; `swap` takes one line's
 * clips out of it and splices them into an existing comp — the same matcher and the same edges a
 * rebuild would produce. `seeded`: how many local files were put in place of downloads.
 */
export async function readAndPlan(args: GatherArgs, options: PlanOptions): Promise<{ plan: BuildPlan; seeded: number }> {
  const times = stageTimes();
  const { inputs, seeded } = await gatherBuild(args, times.done);
  const plan = planBuild(inputs, options);
  times.done("clips");
  console.error(`   [time] ${times.line()}`);
  return { plan, seeded };
}
