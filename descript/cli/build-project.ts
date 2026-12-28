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
 * check` holds the new composition to this draft with nothing to add by hand. The words the build
 * plays that the draft does not have, and the other way round, are listed at the end, and `descript
 * pull` writes them into the draft (`recordBuilt` below). A project the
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
 * --dry-run: plan it and print it, save nothing and write no file but the --report. It is refused (exit 1)
 * where the save would be: the name is in use without --replace, or the composition is frozen. It makes
 * no track labels, so its cut edges can differ from the build's where those are missing or old.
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
 * --llm-match: ask an LLM about each line whose words are not on the tape as written (a
 * paraphrase). Off by default: it costs an embedding search and an API call per line, cached.
 * Without it such a line is text with no audio, in the list of unplaced lines at the end.
 *
 * A build that takes over five minutes is stopped (exit 2), unless it is saving: a save is let
 * finish, however long it takes, and the build says so (lib/time-limit.ts).
 *
 * Draft lines may end with a source-time anchor, `> Host: text {@12:34.5}`, naming
 * the take to use; the matcher tries the nearest occurrence around it first.
 * Lines without one match exactly as before.
 */

import { adviceFrom, EPISODE } from "../lib/command-line.js";
import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandFlags, GATE_FLAGS, orFlagExit, speakerPairs } from "./flags.js";
import { sequencesOfEpisode } from "./open-episode.js";
import { resolveProjectId } from "./shared.js";
import { registerDraft } from "../lib/build/draft-registry.js";
import { cutFromSources, loadEpisodePointers, pointersForDraft, recordComposition, recordSourceAudio, type EpisodePointers } from "../lib/episode/pointers.js";
import { compositionStage } from "../lib/episode/stage.js";
import { pullComposition, sourceTexts } from "../lib/episode/comp-plays.js";
import { writeRecord } from "../lib/episode/step-record.js";
import { countWords, describePlace } from "../lib/episode/step-words.js";
import { buildSegments } from "../lib/build/draft-model.js";
import { buildVerdict, type NameTaken } from "../lib/build/build-verdict.js";
import { validateDraft, formatDraftViolations, draftWarnings, formatDraftWarnings } from "../lib/build/validate-draft.js";
import { takeTimes, type Repeat } from "../lib/build/repeats.js";
import { RETAKE_SECONDS } from "../lib/build/choose-places.js";
import { UNLABELLED } from "../lib/script.js";
import { printUnplaced } from "../lib/build/unplaced.js";
import { printAssemblySummary } from "../lib/build/assembly-verify.js";
import { expandSourceFiles } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { ensureLabels } from "./ensure-labels.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import type { BuildCompositionStats, DescriptDocument } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { isQuote, type ScriptSegment } from "../lib/script.js";
import { quoteLimit, readAndPlan, resolveRefineOpts } from "./plan-build.js";
import { afterSave } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { NO_LIMIT, timeLimit, type TimeLimit } from "../lib/time-limit.js";
import { EXIT, runMain } from "./exit.js";

/** The draft's text, once the pre-flight checks pass: CriticMarkup and collapsed speaker turns stop the
 *  build here, before anything is asked of the network. `skip`: --skip-draft-validation. */
function readDraft(draft: string, skip: boolean): string {
  const markdown = fs.readFileSync(draft, "utf-8");
  if (skip) {
    console.warn("⚠️  --skip-draft-validation: pre-flight draft checks bypassed");
    return markdown;
  }
  const violations = validateDraft(markdown);
  if (violations.length > 0) {
    console.error(formatDraftViolations(violations, draft));
    process.exit(EXIT.refused);
  }
  const warned = formatDraftWarnings(draftWarnings(markdown), draft);
  if (warned) console.warn(warned);
  return markdown;
}

/** `--limit`: the draft up to its Nth quote, with the headings and narration before it. */
function upToQuote(segments: ScriptSegment[], limit: number): ScriptSegment[] {
  let quotesSeen = 0;
  const end = segments.findIndex((s) => {
    if (isQuote(s)) quotesSeen++;
    return quotesSeen > limit;
  });
  return end > 0 ? segments.slice(0, end) : segments;
}

/** Make the per-track labeling files in .labels/ (which FST and the lints read too) exist and be fresh.
 *  Cheap on a repeat build. A build without them lands its edges by level alone, and nothing
 *  afterwards says so, so a failure stops it; --no-label is the way to ask for that. */
async function labelTracks(...args: Parameters<typeof ensureLabels>): Promise<void> {
  try {
    const lab = await ensureLabels(...args);
    console.log(
      `\n   [label] ${lab.written.length} track labeling file(s) current` +
        (lab.retiled.length ? ` (${lab.retiled.length} re-tiled)` : "") +
        (lab.segmented.length ? `; ${lab.segmented.length} segmented` : "") +
        (lab.skipped.length ? `; skipped ${lab.skipped.join(", ")}` : ""),
    );
  } catch (e) {
    throw new Error(`could not label the tracks: ${(e as Error).message}\n   (--no-label builds without labels: cut edges are then placed by level alone)`);
  }
}

/** `--report <file>`: the lines, and the assembly check beside it. */
function writeReports(file: string, stats: BuildCompositionStats): void {
  fs.writeFileSync(file, JSON.stringify(stats.report ?? [], null, 1));
  console.log(`   Build report: ${file} (${stats.report?.length ?? 0} segments)`);
  if (stats.assembly) {
    const assemblyPath = file.replace(/\.json$/i, "") + "-assembly.json";
    fs.writeFileSync(assemblyPath, JSON.stringify(stats.assembly, null, 1));
    console.log(`   Assembly report: ${assemblyPath} (${stats.assembly.findings.length} findings)`);
  }
}

/**
 * After the save, write into the episode's data.toml which draft the composition is built from, which
 * `descript check` reads, and the files the project was made from (`sourceFiles`, when this build
 * proved them). Returns what `recordBuilt` has to say.
 */
async function recordInEpisode(episode: EpisodePointers, o: { projectId: string; name: string; draft: string; sourceFiles: string[]; doc: DescriptDocument; markdown: string; part: boolean }): Promise<string[]> {
  const { dataToml } = episode;
  const did = recordComposition(dataToml, o.projectId, o.name, o.draft);
  if (did === "other-project") {
    console.log(`   ${dataToml} names another project (${episode.projectId}): "${o.name}" not recorded there`);
    return [];
  }
  console.log(`   ${dataToml}: composition "${o.name}" ↔ ${path.relative(episode.episodeDir, o.draft)} (${did})`);
  // The build is saved: what can't be written here is said, and stops nothing.
  try {
    if (recordSourceAudio(dataToml, o.projectId, o.sourceFiles) === "added") console.log(`   ${dataToml}: source_audio recorded (${o.sourceFiles.length} file(s))`);
  } catch (e) {
    console.warn(`   (source_audio not recorded: ${(e as Error).message})`);
  }
  try {
    return await recordBuilt(dataToml, o.name, o.doc, o.markdown, o.part);
  } catch (e) {
    console.warn(`   (the draft and what was built not compared: ${(e as Error).message})`);
    return [];
  }
}

/** How many of the places are listed. */
const PLACES = 40;

/**
 * What the build plays, put on record and told: the lines to print when all else is said, none when the
 * composition says what the draft does. A build plays a few words the draft does not have (what the other
 * speaker says inside a line; a word between two lines a fraction of a second apart, where a cut sounds
 * worse than the word), and may lack some it has (a line whose audio is in another's). It changes no
 * draft: `check` fails on them until a `pull` writes them in, or the draft is worded another way and built again.
 *
 * On record as the last time the two were in step (lib/episode/step-record.ts) is the draft that was
 * built, so that a `pull` knows every difference for the build's. With `--limit` (`part`) it is what the
 * composition plays: the rest of the draft was left out, and a `pull` must not take it for cut.
 */
export async function recordBuilt(dataToml: string, name: string, doc: DescriptDocument, built: string, part: boolean): Promise<string[]> {
  const ep = loadEpisodePointers(dataToml);
  const pair = ep.compositions.find((c) => c.name === name);
  const sources = sourceTexts(ep);
  if (!pair || !sources || !cutFromSources(ep, pair)) return [];
  const pulled = await pullComposition(doc, sources, name, built);
  writeRecord(ep, name, part ? pulled.draft : built);
  if (part || !pulled.places.length) return [];
  const say = adviceFrom("build");
  const { places } = pulled, lines = new Set(places.map((p) => p.line)).size;
  return [
    `\n⚠ ${lines} line(s) of the draft are not what "${name}" plays, ${countWords(places)}`,
    ...places.slice(0, PLACES).map((p) => `   ${describePlace(p)}`),
    ...(places.length > PLACES ? [`   … and ${places.length - PLACES} more`] : []),
    `   ${say("check", ep.episodeDir)} fails until the draft says so too: ${say("pull", ep.episodeDir, { flags: { composition: name } })} brings it into line.`,
  ];
}

/** The list at the end of a build of the lines said again, one line each. `episode`: its folder, where one is known. */
function printRepeats(repeats: readonly Repeat[], episode = EPISODE): void {
  if (repeats.length === 0) return;
  const say = adviceFrom("build"), clip = (text: string): string => (text.length > 90 ? `${text.slice(0, 90)}…` : text);
  console.log(`\n${repeats.length} line(s) said again within ${RETAKE_SECONDS} s, with no {@t}, and the lines around do not say which take: the last plays. ${say("pins", episode)} pins each to it, ${say("pin", "<draft>", { more: ["<line>", "<time>"] })} one to another`);
  for (const { seg, takes } of repeats) console.log(`  ${seg.speaker ?? UNLABELLED}: "${clip(seg.text)}" — said at ${takeTimes(takes)}`);
}

export async function main(time: TimeLimit = NO_LIMIT): Promise<void> {
  const { positional, options } = commandFlags("build", { values: ["name", "sequence", "speakers", "limit", "refine-loud-cuts", "refine-loud", "refine-gain", "refine-reach-scale", "scene"], reads: ["draft"], writes: ["report"], readLists: ["source-audio"], booleans: ["dry-run", "force", "replace", "skip-narration", "one-speaker", "llm-match", "no-label", "segments", "no-refine-loud-cuts", "skip-draft-validation", "allow-retired", "discard-comp-edits", ...GATE_FLAGS] });

  const { speakerOverrides, refine, limit } = orFlagExit(() => ({
    speakerOverrides: speakerPairs(options), // e.g. "narrator:Host,host:Host,guest:Guest"
    refine: resolveRefineOpts(options), // the loud-edge cut round-up, ON by default
    limit: quoteLimit(options),
  }));
  const dryRun = "dry-run" in options;
  const force = "force" in options;
  const replace = "replace" in options;
  const noLabel = "no-label" in options;
  const { draft } = options;
  if (!draft) {
    console.error("Usage: descript build <project> --draft <path> [--name <name>] [--scene <camera>] [--dry-run]");
    console.error("");
    console.error("Build a composition from a markdown draft (live edit).");
    console.error("The draft is validated first (CriticMarkup / collapsed speaker turns);");
    console.error("--skip-draft-validation bypasses that guard (not recommended).");
    process.exit(EXIT.error);
  }
  // Default name comes from the draft filename (e.g. draft2.md → "draft2").
  const name = options.name || path.basename(draft, path.extname(draft)) || "composition";

  // The episode's data.toml (the nearest one above the draft), when it has a [descript] table:
  // it names the project to build in when none is given, and gets the pairing written back.
  const episode = pointersForDraft(draft);
  let input = positional[0] || null;
  if (!input && episode) {
    input = episode.projectId;
    console.log(`Project from ${episode.dataToml}: ${input}`);
  }

  const markdown = readDraft(draft, "skip-draft-validation" in options);

  // 1. Auth + resolve project ID
  const { jwt, projectId } = await resolveProjectId(input);
  const retired = episode?.retired.find((r) => r.projectId === projectId);
  if (episode && retired && !("allow-retired" in options)) {
    console.error(`\n${episode.dataToml} lists this project as retired${retired.note ? ` (${retired.note})` : ""}.`);
    console.error(`The episode's current project is ${episode.projectId}. Build there, or pass --allow-retired to build here anyway.`);
    process.exit(EXIT.refused);
  }

  // 2. Load the project
  const whatIsReplaced = async (clips: number): Promise<NameTaken> => {
    if (!replace) return { clips, replace: { kind: "not-asked" } };
    if ("discard-comp-edits" in options) return { clips, replace: { kind: "whatever-it-holds" } };
    return { clips, replace: { kind: "if-rebuildable", stage: compositionStage(await new ProjectStore(jwt).commitLog(projectId), name) } };
  };
  console.log("\n2. Fetching project...");
  const { store, project: loaded, projectInfo, target: { taken, scope } } = await openLive(jwt, projectId, {
    apply: !dryRun, force, saving: time.saving,
    share: true, // build emits only addComposition/deleteComposition (immer-safe). Fast commit.
    resolve: async (p) => {
      // `name` is the new composition's: only one already called exactly that is replaced
      const existing = p.compositions.find((c) => c.composition.name === name); // over the whole project, the scope aside
      const held = existing && (await whatIsReplaced(existing.taus.length));
      // a name that will be refused whatever the plan says: before any download (a dry run prints the plan first)
      const early = buildVerdict({ name, matched: 1, taken: held, dryRun });
      if (!dryRun && early.kind === "refused") throw new Error(early.why);
      // Sequence twins (lib/sequence-twins.ts): over two sequences that play the same recordings the
      // build matches, snaps and labels within ONE — --sequence, else the sequence the composition it
      // replaces plays; neither refuses. No twins: no scope, as before.
      return { taken: held, scope: resolveSequenceScope(p, { sequence: options.sequence, composition: replace && existing ? name : undefined }) };
    },
  });
  console.log(`   Project: "${projectInfo.name}"`);
  const project = scopedProject(loaded, scope);
  if (scope) console.log(`   Sequence: ${describeScope(loaded, scope)} (sequences over the same recordings left out)`);

  // 3. The draft's lines, and the plan
  const whole = buildSegments(markdown);
  const segments = limit !== undefined ? upToQuote(whole, limit) : whole;
  if (segments.length < whole.length) console.log(`   --limit ${limit}: truncated to ${segments.length} segments`);
  if (!segments.some(isQuote)) {
    store.discard(projectId);
    throw new Error("No quotes found in draft (expected > Speaker: text format)");
  }

  const sourceAudio = options["source-audio"];
  const { plan, seeded } = await readAndPlan(
    {
      project,
      projectId,
      jwt,
      segments,
      speakerOverrides,
      locate: { skipNarration: "skip-narration" in options, oneSpeaker: "one-speaker" in options, llmMatch: "llm-match" in options, episode: sequencesOfEpisode(project, projectId) },
      // The files this project was made from: named here, else the episode's standing pointer.
      sourceAudio: sourceAudio ?? (episode?.projectId === projectId ? episode.sourceAudio : undefined),
      sourceAudioLenient: !sourceAudio,
      noLabel,
      // a dry run makes no labels: it stays offline
      label: noLabel || dryRun ? undefined : () => labelTracks(project, { fetcher: (g) => downloadMediaAudio(jwt, projectId, g), force, segments: "segments" in options, projectId }),
    },
    { name, refine, scene: options.scene },
  );
  const { stats } = plan;
  if (refine)
    console.log(
      `   --refine-loud-cuts: sliding loud (>${refine.loudDb}dB at a normal voice level) cut edges to nearest breath dip within ${refine.reach}s (gain ≥${refine.gainDb}dB, reach-scale ${refine.reachScale})`,
    );
  if (options.report) writeReports(options.report, stats);
  printStats(stats);
  if (stats.assembly) printAssemblySummary(stats.assembly);
  /** The lines a person has to look at, last: with no audio, and said again with no take told. */
  const printOpenLines = () => {
    printUnplaced(stats.report);
    printRepeats(plan.located.repeats, episode?.episodeDir);
    if (plan.located.guesses.length) console.log("\n" + plan.located.guesses.join("\n"));
  };

  // 4. May it be saved?
  const verdict = buildVerdict({ name, matched: stats.matched, taken, dryRun });
  if (verdict.kind === "refused") {
    store.discard(projectId);
    if (dryRun) printOpenLines(); // the plan is what a dry run is for, refused or not
    throw new Error(verdict.why);
  }
  if (verdict.kind === "nothing-placed") {
    store.discard(projectId);
    printOpenLines();
    console.log("\nNo matches — nothing to save.");
    return;
  }
  const { replaces } = verdict;
  if (replaces?.rerun.length) console.log(`   --replace: passes run on "${name}" since its last build, to run again after this one: ${replaces.rerun.join(", ")}`);
  if (replaces) console.log(`   --replace: ${dryRun ? "would delete" : "deleting"} existing "${name}" (${replaces.clips} taus)`);
  if (verdict.kind === "dry-run") {
    store.discard(projectId);
    printOpenLines();
    console.log("\n--dry-run: no changes applied");
    return;
  }

  // 5. Save via ProjectStore (validates internally)
  const edits: Edit[] = [...(replaces ? [{ type: "deleteComposition", compositionName: name } as const] : []), plan.edit];
  const result = applyEdits(project, edits, { share: true });
  console.log(`\n5. Saving live edit...`);
  console.log(`Project: ${projectInfo.name}`);
  const before = store.loaded(projectId);
  const saved = await time.saving(() => store.save(projectId, result, { force, note: { ops: ["build"] } }));
  time.done();
  // Record the pairing: this draft is what the composition is held to from here on
  // (the comp-draft-missing lint).
  registerDraft(projectId, name, draft);
  let otherWords: string[] = [];
  if (episode) {
    // Files named here that all proved to be the uploads become the episode's pointer. A folder with
    // other files in it is not a clean list to record.
    const named = seeded > 0 && sourceAudio ? expandSourceFiles(sourceAudio) : [];
    otherWords = await recordInEpisode(episode, { projectId, name, draft, sourceFiles: named.length === seeded ? named : [], doc: result.doc, markdown, part: segments.length < whole.length });
  }

  // No row: undone from History a build would take with it every edit made in the composition since.
  afterSave({
    projectId, project: result,
    wayBack: replaces ? "the composition it replaced is only in the pre-save backup named above" : `delete what was built, while nothing else has been done to it: descript delete-composition ${projectId} "${name}"`,
  }, before, saved);

  printOpenLines();
  for (const line of otherWords) console.log(line);
  const url = `https://web.descript.com/${projectId}`;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: ${url}`);
}

export function printStats(stats: BuildCompositionStats): void {
  // `matched` is tallied at locate time, BEFORE overlap reconcile nulls some
  // matches — so on its own it overcounts. Reconcile every quote into exactly
  // one bucket so the numbers sum to the total and nothing hides:
  //   withAudio = matched − dropped   (dropped were matched, then removed)
  //   silent    = textOnlyTaus        (not placed, whatever the reason → text, no audio)
  //   dropped   = cross-talk-nested removed entirely
  const r = stats.overlapReconcile;
  // --skip-narration leaves narration as text-only taus on purpose (voiced
  // afterwards by `descript add-narration`); they are not silent quotes.
  const deferred = stats.matchPaths?.["skip-narration"] ?? 0;
  const silent = Math.max(0, (stats.textOnlyTaus ?? 0) - deferred);
  const dropped = r.droppedNested;
  const withAudio = Math.max(0, stats.matched - dropped);
  const noAudio = silent + dropped;

  console.log(`\nQuotes: ${stats.totalQuotes} total`);
  console.log(`  ✓ ${withAudio} placed with audio`);
  if (silent > 0)
    console.log(`  ⚠ ${silent} SILENT text — not placed (listed with the reasons at the end)`);
  if (dropped > 0) console.log(`  ⚠ ${dropped} DROPPED — overlap reconcile removed them entirely`);
  if (stats.lowConfidence > 0) console.log(`  ~ ${stats.lowConfidence} low confidence (placed, but uncertain)`);
  if (r.flaggedSameSpeaker > 0)
    console.log(`  ⚑ ${r.flaggedSameSpeaker} flagged same-speaker-nested (kept — needs review)`);
  if (r.flaggedPassages > 0) console.log(`  ⚑ ${r.flaggedPassages} with a passage that also plays in another line (kept whole — see [FLAG] above)`);
  if (r.trimmedPartial > 0) console.log(`  ↹ ${r.trimmedPartial} trimmed at partial overlap (kept)`);

  if (stats.narrationCount > 0) {
    console.log(
      `Narration: ${stats.narrationCount} segments, ${stats.narrationMatched ?? 0} matched, ${stats.narrationMissed ?? 0} missed` +
        (deferred > 0 ? `, ${deferred} deferred (--skip-narration → descript add-narration)` : ""),
    );
  }
  console.log(`Headings: ${stats.headingCount} markers`);

  if (noAudio > 0) {
    const lines = stats.totalQuotes + stats.narrationCount - deferred;
    const pct = ((noAudio / lines) * 100).toFixed(1);
    console.log(
      `\n⚠️  ${noAudio}/${lines} lines (${pct}%) got NO audio. "matched" above is pre-reconcile — don't read it as success.`,
    );
    console.log(`    Inspect: descript info <project>  ·  grep "[MISS]" / "[SCRIPT]" / "[RECONCILE]" in the log above.`);
  } else {
    console.log(`\n✅ Every line placed with audio.`);
  }
}

// Only run the CLI when executed directly — guard so the module can be imported
// (e.g. to reuse printStats) without kicking off a build.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const MINUTES = 5; // don't sit around if something hangs
  const limit = timeLimit(MINUTES * 60_000, {
    stop: () => {
      console.error(`Fatal: build stopped after ${MINUTES} minutes, before the composition was saved: it is not in the project. Downloads and labels made so far are kept, so a second run is shorter.`);
      process.exit(EXIT.error);
    },
    late: () => console.warn(`   Over ${MINUTES} minutes and still saving. The build is left to finish: stopped during a save, it could not say whether the project was written.`),
  });

  runMain(() => main(limit).finally(() => limit.done()));
}
