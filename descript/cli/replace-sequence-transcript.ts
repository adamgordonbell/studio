#!/usr/bin/env tsx
/**
 * replace-sequence-transcript.ts — a corrected transcript put back on the tracks of its sequence
 * (docs/clean-into-descript.md): spelling, case, punctuation and paragraphs, words merged
 * (`pod cast → Podcast`) and split (`alot → a lot`).
 *
 *   replace-sequence-transcript <project|uuid> <cleaned-combined.md>
 *       [--sequence <name>] [--dry-run] [--min-anchor 0..1] [--force] [--report <path.md>]
 *
 * The input is what `descript dump --sequence` wrote, corrected. A file with a word nobody says, or
 * without a word somebody does, is refused: a transcript is corrected here, never cut. An edit that
 * the merge of the tracks does not give back as asked is left out and named; the rest go in.
 *
 * Edits are live — `descript clone <project>` first if you need safety; `--dry-run` previews. A save that
 * would add a problem the project did not have is refused, exit 1, on a dry run too; --force saves past
 * the gate's findings and lists them (never past new drift).
 */
import { adviceFrom, EPISODE } from "../lib/command-line.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { writeSequenceSyncMarker } from "../lib/sequence-sync-marker.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags, filledIn, numFlag, orFlagExit } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { finishWordsEdit } from "./live-edit.js";
import { resolveProjectId, sequenceOrExit } from "./shared.js";
import { replaceTranscript } from "../lib/clean-into-descript.js";
import { sequenceLabel } from "../lib/doc-helpers.js";
import { compareWithRollup } from "../lib/episode/return-gate.js";
import { withinSequence } from "../lib/sequence-scope.js";
import type { PickedWord } from "../lib/resolve-formatted-words.js";
import { sequencesWithTrack } from "../lib/track-sequences.js";
import { formatTimeTenths, minutesAndSeconds } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";

export async function main() {
  const { positional, options } = commandFlags("replace-sequence-transcript", { values: ["sequence", "min-anchor"], writes: ["report"], booleans: ["dry-run", "force"] });
  const [input, typed] = positional;
  const cleanedPath = typed && inputPath(typed);
  if (!input || !cleanedPath) {
    console.error(
      "usage: replace-sequence-transcript <project|uuid> <cleaned-combined.md>\n" +
        "         [--sequence <name>] [--dry-run] [--min-anchor 0..1] [--force]\n" +
        "         [--report <path.md>]\n\n" +
        "Live edit — run `descript clone <project>` first if you need safety. --dry-run previews.\n" +
        "--min-anchor: the share of words that must be unchanged for the file to be a version of this text (0.5).\n" +
        "--force saves past the save gate's findings, listing them.\n" +
        "--report writes EVERY unanchorable spot (not the console's first-N sample) with timestamps,\n" +
        "which is what you need to reconcile an out-of-date clean against a re-transcribed project.",
    );
    process.exit(EXIT.error);
  }
  const dryRun = options["dry-run"] === "true";
  const minAnchorRatio = orFlagExit(() => numFlag(options, "min-anchor", { min: 0, max: 1 }));

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Loaded "${projectInfo.name}"  ${projectId}`);

  const picked = sequenceOrExit(project.sequences, options.sequence);
  const cleaned = fs.readFileSync(cleanedPath, "utf8");
  const { before, lift, gate: s, made, edits, after, misses } = replaceTranscript(project, picked.mediaRef.id, cleaned, { minAnchorRatio });
  const k = s.stats;
  console.log(
    `Lift: equal=${k.equal} corr=${k.correction} merge=${k.merge} split=${k.split} ` +
      `redistribute=${k.redistribute} deletions=${k.deletions} inserts=${k.inserts} ` +
      `anchored=${(k.anchorRatio * 100).toFixed(1)}%`,
  );
  for (const w of s.warnings) console.warn(`⚠ ${w}`);

  // Full failure report. The console prints a first-N sample, which is fine for a normal
  // in-scope clean (a handful of glossary fixes). It is useless for the case this flag exists
  // for: reconciling a clean written against an OLD transcription with a project that has been
  // re-transcribed. Two STT runs over identical audio disagree on ~5-10% of words, so the lift
  // reports hundreds of unanchorable spots and you need every one, located, to repair the clean.
  if (options.report) {
    const hhmmss = (t: number | undefined) => {
      if (t === undefined) return "  --:--  ";
      const [m, s] = minutesAndSeconds(t, 2);
      return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${s.padStart(5, "0")}`;
    };
    const speakerOf = (w: PickedWord | undefined) =>
      (w?.speaker?.speakerId && before.voiceMap.byId.get(w.speaker.speakerId)) || "?";
    const L: string[] = [
      `# Lift reconciliation report`,
      ``,
      `Project \`${projectInfo.name}\` (${projectId}) · clean \`${cleanedPath}\``,
      ``,
      `anchored **${(k.anchorRatio * 100).toFixed(1)}%** · equal ${k.equal} · corr ${k.correction} · merge ${k.merge} · split ${k.split}`,
      ``,
      `Fix the CLEAN toward the project, not the reverse — the project holds the audio.`,
      ``,
      `## Inserts — ${lift.unsupported.length}`,
      ``,
      `A word in the clean with no audio to anchor to: this project's transcription never heard it.`,
      `Remove it from the clean, or correct it to what was actually said.`,
      ``,
      `| after (in clean) | preceding context | reason |`,
      `|---|---|---|`,
      ...lift.unsupported.map(
        (u) => `| \`${u.after.join(" ").replace(/\|/g, "\\|")}\` | …${u.before.slice(-8).join(" ").replace(/\|/g, "\\|")} | ${u.reason} |`,
      ),
      ``,
      `## Deletions — ${lift.deletions.length}`,
      ``,
      `Words this project heard that the clean lacks. Add them back to the clean.`,
      ``,
      `| time | speaker | words |`,
      `|---|---|---|`,
      ...lift.deletions.map((d) => {
        const w = d.sources[0];
        return `| ${hhmmss(w?.at)} | ${speakerOf(w)} | ${d.sources.map((x) => x.bare).join(" ").replace(/\|/g, "\\|")} |`;
      }),
      ``,
      `## Skipped — ${lift.skipped.length}`,
      ``,
      `The two disagree on WHO spoke (near crosstalk). Original text kept. Fix the speaker label in the`,
      `clean, or hand-fix in Descript.`,
      ``,
      `| time | speaker | before | after | reason |`,
      `|---|---|---|---|---|`,
      ...lift.skipped.map((sk) => {
        const w = sk.sources[0];
        return `| ${hhmmss(w?.at)} | ${speakerOf(w)} | \`${sk.sources.map((x) => x.bare).join(" ").replace(/\|/g, "\\|")}\` | \`${sk.after.join(" ").replace(/\|/g, "\\|")}\` | ${sk.reason} |`;
      }),
      ``,
    ];
    fs.writeFileSync(options.report, L.join("\n"));
    console.log(
      `Report: ${options.report} — ${lift.unsupported.length} inserts, ${lift.deletions.length} deletions, ${lift.skipped.length} skipped`,
    );
  }
  const say = adviceFrom("replace-sequence-transcript");
  if (lift.skipped.length > 0) {
    console.warn(`⚠ ${lift.skipped.length} change(s) SKIPPED (kept original — could not be safely placed):`);
    for (const sk of lift.skipped.slice(0, 12)) {
      console.warn(`    "${sk.sources.map((x) => x.bare).join(" ")}" → "${sk.after.join(" ")}"  (${sk.reason})`);
    }
    console.warn(`    → these spots keep their original text; hand-fix in Descript or handle at the compose stage.`);
  }
  if (!s.ok) {
    for (const e of s.errors) console.error(filledIn(`✗ ${e}`));
    store.discard(projectId);
    process.exit(EXIT.refused);
  }

  if (misses.length > 0) {
    console.warn(`⚠ ${misses.length} edit(s) NOT MADE; the text there stays as it was:`);
    for (const m of misses) console.warn(`    ${formatTimeTenths(m.at)} "${m.edit.sources.map((w) => w.formatted).join(" ")}" → "${m.edit.words.map((w) => w.formatted).join(" ")}": ${m.why}`);
  }
  if (misses.length > 0 && compareWithRollup(withinSequence(before, picked.mediaRef.id)).some((c) => !c.equal)) {
    console.warn(`  The stored text is not what the merge of the tracks gives today, so an edit can move words beside it: ${say("edit", "reset-sequence-words", { more: [projectId] })} first, then dump and clean again.`);
  }
  const differs = misses.length + lift.skipped.length > 0;
  if (differs) console.warn(`  ${cleanedPath} still has ${misses.length + lift.skipped.length} edit(s) the project does not: ${filledIn(say("sync", EPISODE))} brings the file in line with the project.`);
  if (made.length === 0) {
    console.log(differs ? "✗ no edit could be made; nothing written" : "The project already says what the file says; nothing to write.");
    store.discard(projectId);
    if (differs) process.exit(EXIT.refused);
    mark();
    return;
  }
  console.log(`${made.length} edit(s) made, each back in the sequence as asked.`);

  // a recording can be in several sequences: each is rolled up again
  const refs = new Set(edits.flatMap((e) => (e.type === "setTrackWords" ? [e.trackMediaRefId] : [])));
  const others = sequencesWithTrack(before, refs);
  if (others.length > 1) console.log(`Note: edited source(s) back ${others.length} sequences — rebuilding all: ${others.map((x) => `"${sequenceLabel(x) || x.mediaRef.id.slice(0, 8)}"`).join(", ")}`);

  const saved = await finishWordsEdit({ store, projectId, before, project: after, apply: !dryRun, toSave: "run without --dry-run to save", force: "force" in options });
  if (!saved) return;
  console.log(`\n✅ Committed to "${projectInfo.name}" (live).`);
  mark();

  /** The receipt that project and file hold the same words, which they do not where an edit was left out. */
  function mark() {
    if (dryRun || differs) return;
    const marker = writeSequenceSyncMarker(cleanedPath, cleaned, { project: projectId, projectName: projectInfo.name, op: "replace-sequence-transcript" });
    if (marker) console.log(`Sync marker: ${marker} (episode_status Phase 5 "push" reads it)`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
