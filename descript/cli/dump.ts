#!/usr/bin/env tsx
/**
 * dump.ts — Reverse a Descript project back to `> speaker:` markdown. One command, three targets:
 *
 *   descript dump <project> --comp <name>        a COMPOSITION (the edited timeline)
 *   descript dump <project> --sequence [<name>]  a SEQUENCE's combined source transcript
 *                                                (as stored — the `get` half of the
 *                                                clean-into-descript round-trip)
 *   descript dump <project> --track <name>       a single TRACK's source transcript
 *
 * When an episode's data.toml names the project (under $FST_CHAIN_DIR), a sequence whose transcript
 * is bare is written bare, and so are the clips of the unlabelled one, as the episode's files have them.
 * A struck clip's words are left out of a composition dump, and counted.
 *
 * All three resolve speakers through the project's own voiceMap and render via the SAME
 * scriptToMarkdown, so every dump speaks the pipeline's shared `> speaker:` format. The
 * `--sequence` output is what you clean with /transcript-clean and feed to
 * `replace-sequence-transcript`.
 *
 * Usage:
 *   dump [project-id-or-url]                    # interactive picker (composition)
 *   dump [project-id-or-url] --comp <name> [--output draft.md]
 *   dump [project-id-or-url] --sequence [<name>] [--output combined.md]
 *   dump [project-id-or-url] --track <name> [--output track.md]
 *
 *   --strikes                  (composition mode) emit strike-ready markdown — the exact
 *                              non-coalesced segment structure `edit apply-strikes` diffs
 *                              against. Mark cuts with ~~strikethrough~~ ONLY; change no
 *                              other words. See reference/remove-retakes/.
 *   --highlights               report text highlighted in the Descript app (comp
 *                              time, colour, tau, the marked words + context)
 *                              instead of a transcript. Scans every composition
 *                              unless --comp narrows it. Composition-layer only.
 *   --publish                  emit website-publish format (## H2 + `**Name:**`
 *                              labels) instead of the `> speaker:` draft format.
 *   --speakers host:Host,...   display-name map for --publish (default: title-case)
 *   --alignment <path>         (stub) write a word→time alignment JSON for the TOC
 */

import { commandLine } from "../lib/command-line.js";
import fs from "node:fs";
import { writeSequenceSyncMarker } from "../lib/sequence-sync-marker.js";
import { fileURLToPath } from "node:url";
import {
  createBackup,
} from "../lib/descript-api";
import { resolveProject } from "../lib/doc-helpers.js";
import { nameOf } from "../lib/pick-comp.js";
import { buildStrikeMarkdown } from "../lib/apply-strikes-edits.js";
import { pickSequence, sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { readingOf, unlabelledSource, type Sources } from "../lib/episode/sources.js";
import type { ResolvedProject } from "../lib/types.js";
import { sourcesOfProject } from "./open-episode.js";
import { compositionOrExit, prompt, resolveProjectId } from "./shared.js";
import { collectHighlights, dumpComposition, dumpTrack, renderHighlights } from "../lib/dump.js";
import { commandFlags, orFlagExit, speakerPairs } from "./flags.js";
import { EXIT, runMain } from "./exit.js";

/** The name of the composition a number typed at the list means; undefined when it is no number on it. */
export function pickedName(listed: readonly { name?: string }[], answer: string): string | undefined {
  const i = Number(answer) - 1;
  return Number.isInteger(i) && i >= 0 && i < listed.length ? nameOf(listed[i]) : undefined;
}

/** Is a sequence's transcript file bare, or to be? */
function isWrittenBare(project: ResolvedProject, sources: Sources<string | undefined>, name?: string): boolean {
  const ref = sources.length ? pickSequence(project, name).mediaRef.id : undefined;
  const source = sources.find((s) => pickSequence(project, s.sequence).mediaRef.id === ref);
  const { transcript: file } = source ?? {};
  return !!source && readingOf({ ...source, transcript: file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "" }).voice !== undefined;
}

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("dump", {
    values: ["comp", "track", "speakers"], writes: ["output", "alignment"],
    optional: ["sequence"], // its name may be left out
    booleans: ["force", "no-coalesce", "publish", "strikes", "highlights"],
  });
  const seqMode = "sequence" in options;
  const seqName = options.sequence || null;
  const trackName = options.track ?? null;
  const outputPath = options.output;
  const force = "force" in options;
  const noCoalesce = "no-coalesce" in options;
  const publish = "publish" in options;
  const strikes = "strikes" in options;
  const highlights = "highlights" in options;

  // { host: "Host", guest: "Guest" }, keyed lowercased
  const speakerNames = Object.fromEntries(orFlagExit(() => speakerPairs(options)));

  if (options.alignment) {
    // STUB: word→time alignment export. The heading TOC no longer needs it: `descript chapters`
    // reads chapter times off the markers.
    // Needs composition-PLAYBACK times per word (accumulate tau audioSegment
    // durations in timeline order, then distribute each tau's FormattedWord
    // times within its slot) — FormattedWord.startTime is SOURCE-recording time,
    // not playback, so it can't be emitted directly.
    console.error(
      "--alignment is not implemented yet (needs tau-playback-time accumulation).\n" +
        "For a heading TOC or chapters use: descript chapters <project> --comp <name> --format toc",
    );
    process.exit(EXIT.error);
  }
  // Support: descript dump <project> <composition> (positional) or --comp <name>
  let compName: string | null = options.comp ?? positional[1] ?? null;

  const { jwt, projectId } = await resolveProjectId(positional[0], console.error);

  // Fetch
  console.error("Fetching project...");
  const backup = await createBackup(jwt, projectId, { force });
  const doc = backup.doc;
  console.error(`Project: "${backup.project.name}"`);

  // the composition typed, by its own name from here on (a --sequence / --track dump reads none)
  if (compName && !seqMode && !trackName) compName = compositionOrExit(doc.compositions ?? [], compName).name ?? compName;

  // --highlights: report marked text instead of dumping a transcript. No
  // composition picker — with no --comp it scans every composition, which is
  // what you want from a report ("where are the marks?").
  if (highlights) {
    const hits = collectHighlights(doc, compName ?? undefined);
    if (hits.length === 0) {
      console.error(`\nNo highlights${compName ? ` in "${compName}"` : ""}.`);
      return;
    }
    const md = renderHighlights(hits);
    if (outputPath) {
      fs.writeFileSync(outputPath, md);
      console.error(`Written: ${outputPath}`);
    } else {
      process.stdout.write(md);
    }
    console.error(`\n${hits.length} highlight${hits.length === 1 ? "" : "s"}`);
    return;
  }

  // --sequence / --track: dump a SOURCE transcript instead of a composition.
  if (seqMode || trackName) {
    const bare = seqMode && isWrittenBare(resolveProject(doc), sourcesOfProject(projectId) ?? [], seqName ?? undefined);
    const markdown = seqMode || trackName === null
      ? sequenceMarkdown(doc, seqName ?? undefined, { coalesce: !noCoalesce, bare })
      : dumpTrack(doc, trackName, { coalesce: !noCoalesce });
    if (outputPath) {
      fs.writeFileSync(outputPath, markdown);
      console.error(`Written: ${outputPath}`);
      if (seqMode) {
        const marker = writeSequenceSyncMarker(outputPath, markdown, { project: projectId, projectName: backup.project.name, op: "dump --sequence" });
        if (marker) console.error(`Sync marker: ${marker} (episode_status Phase 5 "push" reads it)`);
      }
    } else {
      process.stdout.write(markdown);
    }
    if (seqMode) console.error(`\nNext: clean it, then  ${commandLine("replace-sequence-transcript", projectId, { more: ["<cleaned.md>"] })}`);
    return;
  }

  // Pick composition
  const compositions = doc.compositions || [];
  const withTaus = compositions.filter((c) => (c.timeline?.superTau?.taus?.length || 0) > 0);

  if (!compName) {
    console.error("\nCompositions:");
    for (let i = 0; i < withTaus.length; i++) {
      const c = withTaus[i];
      const tauCount = c.timeline?.superTau?.taus?.length || 0;
      console.error(`  ${String(i + 1).padStart(2)}. ${(c.name || "Untitled").padEnd(30)} (${tauCount} taus)`);
    }
    const answer = await prompt("\nPick a composition (number): ");
    const picked = pickedName(withTaus, answer);
    if (picked === undefined) {
      console.error("Invalid selection.");
      process.exit(EXIT.error);
    }
    compName = picked;
    console.error(`Selected: "${compName}"`);
  }

  // Dump
  console.error(`\nDumping "${compName}"...`);
  let markdown: string;
  if (strikes) {
    const resolved = resolveProject(doc);
    const r = buildStrikeMarkdown(resolved, { compositionName: compName });
    markdown = r.markdown;
    console.error(`\nStrike-ready: ${r.stats.taus} taus → ${r.stats.segments} segments, ${r.stats.words} words`);
    console.error(`Mark cuts with ~~strikethrough~~ ONLY — change no other words.`);
    console.error(`Then: ${commandLine("edit", "apply-strikes", { more: [projectId], flags: { composition: compName, from: "<struck.md>" } })}`);
  } else {
    const unlabelled = unlabelledSource(sourcesOfProject(projectId) ?? []);
    const r = dumpComposition(doc, compName, {
      ...(unlabelled && { unlabelledRef: pickSequence(resolveProject(doc), unlabelled.sequence).mediaRef.id }),
      coalesce: !noCoalesce,
      publish,
      speakerNames,
    });
    markdown = r.markdown;
    const stats = r.stats;
    console.error(`\n${stats.tauCount} taus → ${stats.quoteTaus} labelled, ${stats.narrationTaus} unlabelled, ${stats.markerCount} markers${stats.struck ? `; ${stats.struck} struck clip(s) left out` : ""}`);
  }

  if (outputPath) {
    fs.writeFileSync(outputPath, markdown);
    console.error(`Written: ${outputPath}`);
  } else {
    process.stdout.write(markdown);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
