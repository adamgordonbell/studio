#!/usr/bin/env tsx
/**
 * insert-words.ts — add words the transcription missed to a track, at their times in the file.
 *
 *   insert-words <project> <plan.json> [--apply] [--force] [--include-quiet] [--force-displace]
 *   insert-words <project> --breaks-from <document.json> [--apply] [--force]
 *
 * For speech said under the other speaker that the transcriber dropped: the voice is on the
 * track, the transcript has no word for it, so nothing downstream (crosstalk, spread, the
 * sequence text, a draft) can see it. `replace-sequence-transcript` corrects words a project
 * already has and refuses an insert, because a cleaned text gives an inserted word no audio.
 * Here each word comes with its own time, from a second listen of that track.
 *
 * plan.json, times in seconds of the track's own file:
 *   { "adam": [ { "word": "because", "start": 5719.38, "end": 5719.50 }, … ], "don": [ … ] }
 *
 * Each word is decided by itself (lib/insert-words.ts), and the ones that are held do not stop the
 * others. Held:
 *   no place                   under 30 ms between its neighbours (it is never put over one), or no letters
 *   likely bleed               quieter than 0.25 of another recording's level over its span: that voice heard
 *                              through this microphone. --include-quiet puts it in
 *   pushes out a louder word   the sequence text would lose a word that is louder than it. The roll-up takes
 *                              one word at a time, and a long quiet word can cost it several.
 *                              --force-displace puts it in
 * Printed for each: its level against the loudest other recording's (Descript's stored level, times the
 * clip's gain), what it comes to in each sequence (it surfaces, stays under a word of the other speaker, or
 * is under a silence), and every word of the text its arrival pushes out, with that word's level.
 *
 * Each new word takes the speaker of the track's nearest word. Every track that plays the file takes the
 * words, and every sequence is rolled up again from its tracks.
 *
 * A track's paragraph breaks belong to each sequence's own copy of it, while the words are the
 * file's and shared. So after the words are replaced, every copy gets back the breaks it had.
 * `--breaks-from` does only that second half from a saved document: each track copy's breaks as
 * they were there, matched by sequence and track name (the repair for a word change that carried
 * one sequence's breaks into another).
 *
 * Dry run unless --apply: prints the decisions, the words the text loses, and what the save gate says.
 * New text/alignment drift is refused, and so is a save the gate finds a new problem in (on a dry run too);
 * --force saves past the gate, not past drift, and lists what it found.
 *
 * Exit 0: every word goes in. 3: some do, the others are held. 1: none does, or the save is refused.
 */
import fs from "node:fs";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { finishWordsEdit } from "./live-edit.js";
import { resolveProjectId } from "./shared.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { breaksOf, decidedLine, decidedSummary, decideInsert, lostLine, trackNamed, type Plan } from "../lib/insert-words.js";
import type { DescriptDocument } from "../lib/types.js";
import { EXIT, exitFor, runMain } from "./exit.js";

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("insert-words", { reads: ["breaks-from"], booleans: ["apply", "force", "include-quiet", "force-displace"] });
  const [input, plannedIn] = positional;
  const planPath = plannedIn && inputPath(plannedIn);
  if (!input || (!planPath && !options["breaks-from"])) {
    console.error("Usage: descript insert-words <project> <plan.json> [--apply] [--force] [--include-quiet] [--force-displace]");
    process.exit(EXIT.error);
  }
  const apply = "apply" in options;
  const plan = planPath ? (JSON.parse(fs.readFileSync(planPath, "utf8")) as Plan) : {};
  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Project: "${projectInfo.name}"`);

  const unknown = Object.keys(plan).filter((name) => !trackNamed(project, name));
  if (unknown.length) {
    console.error(`✗ no track named ${unknown.map((n) => `"${n}"`).join(", ")} (have ${[...new Set(project.tracks.map((x) => x.scene.name))].join(", ")}). Nothing placed.`);
    store.discard(projectId);
    process.exit(EXIT.refused);
  }
  let breaks = breaksOf(project);
  if (options["breaks-from"]) {
    const raw = JSON.parse(fs.readFileSync(options["breaks-from"], "utf8")) as { doc?: DescriptDocument } & DescriptDocument;
    breaks = breaksOf(resolveProject(structuredClone(raw.doc ?? raw)));
  }
  const decided = decideInsert(project, plan, { breaks, includeQuiet: "include-quiet" in options, forceDisplace: "force-displace" in options });
  const { words, project: result, lost, breakLines } = decided;
  const held = words.filter((d) => d.held);
  if (words.length > held.length) console.log("\nGoing in:");
  for (const d of words) if (!d.held) console.log(`  + ${decidedLine(d)}`);
  if (held.length) console.log("\nHeld:");
  for (const d of held) console.log(`  ✗ ${decidedLine(d)}`);
  if (lost.length) console.log("\nWords the sequence text loses:");
  for (const l of lost) console.log(`  - ${lostLine(l)}`);
  if (words.length) console.log(["", ...decidedSummary(decided)].join("\n"));
  if (breakLines.length) console.log(["", ...breakLines].join("\n"));
  const code = exitFor({ done: words.length - held.length, not: held.length });
  if (!result) {
    console.log("Nothing to change.");
    store.discard(projectId);
    if (code) process.exit(code);
    return;
  }

  console.log("");
  project.sequences.forEach((s, i) => console.log(`sequence "${sequenceLabel(s)}": ${s.formattedWords.length} words → ${result.sequences[i].formattedWords.length} after the roll-up`));
  const saved = await finishWordsEdit({ store, projectId, before: project, project: result, apply, force: "force" in options });
  if (saved) console.log(`\nSaved to "${projectInfo.name}".`);
  if (code) process.exitCode = code;
}

if (process.argv[1]?.endsWith("insert-words.ts")) {
  runMain(main);
}
