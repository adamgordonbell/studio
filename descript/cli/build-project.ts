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
 * --llm-match: ask an LLM about each line whose words are not on the tape as written (a
 * paraphrase). Off by default: it costs an embedding search and an API call per line, cached.
 * Without it such a line is text with no audio, in the list of unplaced lines at the end.
 *
 * Draft lines may end with a source-time anchor, `> Host: text {@12:34.5}`, naming
 * the take to use; the matcher tries the nearest occurrence around it first.
 * Lines without one match exactly as before.
 */

import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { registerDraft } from "../lib/build/draft-registry.js";
import { loadEpisodePointers, pointersForDraft, recordComposition, recordSourceAudio } from "../lib/episode/pointers.js";
import { compositionStage } from "../lib/episode/stage.js";
import { pullComposition } from "../lib/episode/comp-plays.js";
import { buildSegments } from "../lib/build/draft-model.js";
import { validateDraft, formatDraftViolations, draftWarnings, formatDraftWarnings } from "../lib/build/validate-draft.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { printUnplaced } from "../lib/build/unplaced.js";
import { printAssemblySummary } from "../lib/build/assembly-verify.js";
import { expandSourceFiles } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { ensureLabels } from "./ensure-labels.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import type { BuildCompositionStats } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { isQuote } from "../lib/script.js";
import { parseSpeakersOpt, planBuild, resolveRefineOpts } from "./plan-build.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["draft", "name", "sequence", "speakers", "limit", "source-audio", "report", "refine-loud-cuts", "refine-loud", "refine-gain", "refine-reach-scale", "scene"], booleans: ["dry-run", "force", "replace", "skip-narration", "one-speaker", "cascade-debug", "llm-match", "no-label", "segments", "no-refine-loud-cuts", "skip-draft-validation", "allow-retired", "discard-comp-edits", ...GATE_FLAGS] });

  const dryRun = "dry-run" in options;
  const force = "force" in options;
  const replace = "replace" in options;
  const skipNarration = "skip-narration" in options;
  const oneSpeaker = "one-speaker" in options;
  const cascadeDebug = "cascade-debug" in options;
  const llmMatch = "llm-match" in options;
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
  // `name` is the new composition's: only one already called exactly that is replaced
  const replaces = replace && loaded.compositions.some((c) => c.composition.name === name);
  let scope;
  try {
    scope = resolveSequenceScope(loaded, { sequence: options.sequence, composition: replaces ? name : undefined });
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
      if (isQuote(s)) quotesSeen++;
      return quotesSeen > limit;
    });
    if (truncIdx > 0) {
      segments = segments.slice(0, truncIdx);
      console.log(`   --limit ${limit}: truncated to ${segments.length} segments`);
    }
  }

  const quoteCount = segments.filter(isQuote).length;
  if (quoteCount === 0) {
    store.discard(projectId);
    throw new Error("No quotes found in draft (expected > Speaker: text format)");
  }

  const speakerOverrides = parseSpeakersOpt(speakersOpt);

  const { located, built } = await planBuild({
    project,
    projectId,
    jwt,
    segments,
    name,
    speakerOverrides,
    locate: { skipNarration, cascadeDebug, oneSpeaker, llmMatch },
    // The files this project was made from: named here, else the episode's standing pointer.
    sourceAudio: options["source-audio"] ?? (episode?.projectId === projectId ? episode.sourceAudio : undefined),
    sourceAudioLenient: !options["source-audio"],
    onSourceAudio: (seeded) => {
      // Files named here that proved to be the uploads become the episode's pointer.
      if (seeded === 0 || !options["source-audio"] || !episode || dryRun) return;
      const files = expandSourceFiles(options["source-audio"]);
      if (files.length !== seeded) return; // a folder with other files in it: not a clean list to record
      const did = recordSourceAudio(episode.dataToml, projectId, files);
      if (did === "added") console.log(`   ${episode.dataToml}: source_audio recorded (${files.length} file(s))`);
    },
    refine,
    scene: options.scene,
    noLabel,
    // Pre-step: ensure the per-track LABELING files exist/fresh in .labels/ (the
    // files FST, the lints, and — as the arc lands — build itself read). Cheap on
    // repeat builds (freshness guard). A failure stops the build (below).
    // Skip with --no-label or on --dry-run (keep dry-run offline).
    beforeEnergy:
      noLabel || dryRun
        ? undefined
        : async () => {
            try {
              const fetcher: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);
              const lab = await ensureLabels(project, { fetcher, force, segments: withSegments, projectId });
              console.log(
                `\n   [label] ${lab.written.length} track labeling file(s) current` +
                  (lab.retiled.length ? ` (${lab.retiled.length} re-tiled)` : "") +
                  (lab.segmented.length ? `; ${lab.segmented.length} segmented` : "") +
                  (lab.skipped.length ? `; skipped ${lab.skipped.join(", ")}` : ""),
              );
            } catch (e) {
              // Cut placement reads the labels: a build without them lands its edges by level
              // alone, and nothing afterwards says so. Stop; --no-label is the way to ask for that.
              throw new Error(`could not label the tracks: ${(e as Error).message}\n   (--no-label builds without labels: cut edges are then placed by level alone)`);
            }
          },
  });
  if (refine)
    console.log(
      `   --refine-loud-cuts: sliding loud (>${refine.loudDb}dB) cut edges to nearest breath dip within ${refine.reach}s (gain ≥${refine.gainDb}dB, reach-scale ${refine.reachScale})`,
    );
  const edits: Edit[] = [built.edit];
  located.stats.textOnlyTaus = countTextOnlySpecs(edits);
  located.stats.assembly = built.assembly;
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
    store.discard(projectId);
    printUnplaced(located.stats.report);
    console.log("\n--dry-run: no changes applied");
    return;
  }

  if ((located.stats.matched ?? 0) === 0) {
    store.discard(projectId);
    printUnplaced(located.stats.report);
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
      const stage = compositionStage(await store.commitLog(projectId), name);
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

  printUnplaced(located.stats.report);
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
    console.log(`    Inspect: descript info <project>  ·  grep "[MISS]" / "[SCRIPT]" / "[RECONCILE]" in the log above.`);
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
    console.error(`Fatal: build timed out after ${TIMEOUT_MS / 60_000} minutes`);
    process.exit(2);
  }, TIMEOUT_MS);
  timer.unref();

  main().finally(() => clearTimeout(timer)).catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
