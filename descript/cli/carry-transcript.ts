#!/usr/bin/env tsx
/**
 * carry-transcript.ts — put another project's track transcripts onto this project's tracks.
 *
 *   carry-transcript <project|uuid> --from <backup.debackup|document.json> [--dry-run]
 *                    [--tolerance-ms N] [--force]
 *
 * For starting a project over on the same audio. A fresh project gets a fresh transcription,
 * and two transcription runs over identical audio disagree on a few percent of words — enough
 * that `replace-sequence-transcript` (which only re-labels words the project already has)
 * refuses the old cleaned text. But the old project's per-track words are already that text,
 * timed against the same files. This copies them across: each target track takes the words of
 * the source track with the same name, speaker ids re-pointed at the target's own voices, and
 * every sequence is rolled up again from its tracks.
 *
 * Only words move. Word times are per audio file, so nothing done to the source's timeline
 * (spreads, spacers, compositions) comes with them. Refuses unless each pair of tracks has the
 * same audio length (`--tolerance-ms`, default 3, as `replace-media`), since the times would
 * otherwise point at the wrong audio.
 *
 * LIVE: saves to the project unless --dry-run. The save gate refuses a save that would add a
 * problem the project did not have (exit 1, on a dry run too); --force saves past it and lists
 * what it found. New drift is always refused.
 */
import fs from "node:fs";
import JSZip from "jszip";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { finishWordsEdit } from "./live-edit.js";
import { resolveProjectId } from "./shared.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { carryTranscriptEdits } from "../lib/carry-transcript.js";
import { EXIT, runMain } from "./exit.js";

async function loadSource(p: string): Promise<ResolvedProject> {
  const json = p.endsWith(".json")
    ? fs.readFileSync(p, "utf8")
    : await (async () => {
        const f = (await JSZip.loadAsync(fs.readFileSync(p))).file("document.json");
        if (!f) throw new Error(`${p}: no document.json inside`);
        return f.async("string");
      })();
  return resolveProject(JSON.parse(json) as DescriptDocument);
}

async function main() {
  const { positional, options } = commandFlags("carry-transcript", { values: ["tolerance-ms"], reads: ["from"], booleans: ["dry-run", "force"] });
  const [input] = positional;
  if (!input || !options.from) {
    console.error("usage: carry-transcript <project|uuid> --from <backup.debackup|document.json> [--dry-run] [--tolerance-ms N] [--force]");
    process.exit(EXIT.error);
  }
  const dryRun = options["dry-run"] === "true";
  const tolS = (orFlagExit(() => numFlag(options, "tolerance-ms", { min: 0 })) ?? 3) / 1000;

  const source = await loadSource(options.from);
  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Loaded "${projectInfo.name}"  ${projectId}`);

  const { edits, problems, lines } = carryTranscriptEdits(project, source, tolS);
  for (const l of lines) console.log(`  ${l}`);
  if (problems.length) {
    for (const p of problems) console.error(`✗ ${p}`);
    store.discard(projectId);
    process.exit(EXIT.refused);
  }
  for (const s of project.sequences) edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id } as Edit);

  const result = applyEdits(project, edits);
  for (const s of result.sequences) console.log(`  sequence "${sequenceLabel(s)}": ${s.formattedWords.length} words after the roll-up`);

  const saved = await finishWordsEdit({ store, projectId, before: project, project: result, apply: !dryRun, toSave: "run without --dry-run to save", force: "force" in options });
  if (!saved) return;
  console.log(`\n✅ Committed to "${projectInfo.name}" (live).`);
}

if (process.argv[1]?.endsWith("carry-transcript.ts")) {
  runMain(main);
}
