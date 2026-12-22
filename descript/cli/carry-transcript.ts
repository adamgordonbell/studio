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
import { finishLiveEdit } from "./live-edit.js";
import { resolveProjectId } from "./shared.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { validateDrift } from "../lib/validate-drift.js";
import type { DescriptDocument, ResolvedProject, ResolvedTrack } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { carryRecordingWordsEdit } from "../lib/recording-words.js";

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

const lower = (s: string | undefined) => (s ?? "").trim().toLowerCase();
const audioDur = (t: ResolvedTrack) => (t.mediaRef as { audio?: { duration?: number } }).audio?.duration;

/** Each track of `project` given every word of the source track of its name, played there or not:
 *  the recording is the same, and a stretch silenced in either project may be restored in this one. */
export function carryTranscriptEdits(project: ResolvedProject, source: ResolvedProject, tolS: number): { edits: Edit[]; problems: string[]; lines: string[] } {
  const nameToId = new Map<string, string>();
  for (const v of project.voiceMap.voices) nameToId.set(lower(v.name), v.id);

  const edits: Edit[] = [];
  const problems: string[] = [];
  const lines: string[] = [];
  for (const t of project.tracks) {
    const name = t.scene.name ?? t.mediaRef.id;
    const from = source.tracks.find((s) => lower(s.scene.name) === lower(name));
    if (!from) {
      problems.push(`track "${name}": no track of that name in the source (it has ${source.tracks.map((s) => `"${s.scene.name}"`).join(", ")})`);
      continue;
    }
    const a = audioDur(from);
    const b = audioDur(t);
    if (a === undefined || b === undefined || Math.abs(a - b) > tolS) {
      problems.push(`track "${name}": audio is ${b?.toFixed(3)} s here and ${a?.toFixed(3)} s in the source — not the same file, the word times would not apply`);
      continue;
    }
    let unmapped: string | undefined;
    const edit = carryRecordingWordsEdit(t, from, (w) => {
      const sid = w.speaker?.speakerId;
      if (!sid) return w;
      const id = nameToId.get(lower(source.voiceMap.byId.get(sid)));
      if (!id) unmapped ??= source.voiceMap.byId.get(sid) ?? sid;
      return { ...w, speaker: { ...w.speaker, speakerId: id ?? sid } };
    });
    if (unmapped) {
      problems.push(`track "${name}": the source's speaker "${unmapped}" has no voice of that name here (have ${[...nameToId.keys()].join(", ")})`);
      continue;
    }
    lines.push(`"${name}": ${t.alignment.length} words → ${from.alignment.length} from the source`);
    edits.push(edit);
  }
  return { edits, problems, lines };
}

async function main() {
  const { positional, options } = commandFlags({ values: ["from", "tolerance-ms"], booleans: ["dry-run", "force"] });
  const [input] = positional;
  if (!input || !options.from) {
    console.error("usage: carry-transcript <project|uuid> --from <backup.debackup|document.json> [--dry-run] [--tolerance-ms N] [--force]");
    process.exit(1);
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
    process.exit(1);
  }
  for (const s of project.sequences) edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id } as Edit);

  const before = new Set(validateDrift(project));
  const result = applyEdits(project, edits);
  const drift = validateDrift(result).filter((d) => !before.has(d));
  if (drift.length) {
    console.error(`✗ ${drift.length} new text/alignment drift issue(s) after the roll-up — not saving. First: ${drift[0]}`);
    store.discard(projectId);
    process.exit(1);
  }
  for (const s of result.sequences) console.log(`  sequence "${sequenceLabel(s)}": ${s.formattedWords.length} words after the roll-up`);

  const saved = await finishLiveEdit({ store, projectId, project: result, apply: !dryRun, toSave: "run without --dry-run to save", forcePastGate: "force" in options, oldFindingsOk: true });
  if (!saved) return;
  console.log(`\n✅ Committed to "${projectInfo.name}" (live).`);
}

if (process.argv[1]?.endsWith("carry-transcript.ts")) {
  main().catch((e: Error) => {
    console.error(`Fatal: ${e.message}`);
    process.exit(1);
  });
}
