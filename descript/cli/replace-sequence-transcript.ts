#!/usr/bin/env tsx
/**
 * replace-sequence-transcript.ts — the COUNT-FREE clean-into-Descript round-trip
 * (docs/clean-into-descript.md). It replaced the retired `import-transcript` importer, which
 * was markdown-locked to a 1:1 `setWord` and rejected merges/splits. This one is time-driven
 * (`setTrackWords`, T4), so a clean that changes word count — glossary merges
 * (`pod cast → Podcast`), splits (`alot → a lot`) — goes back in.
 *
 *   replace-sequence-transcript <project|uuid> <cleaned-combined.md>
 *       [--sequence <name>] [--dry-run] [--allow-discourse] [--max-deletions N] [--force]
 *
 * Flow (all built primitives): load live → pick sequence (--sequence; refused where there are several and none is named) → lift the clean onto the current
 * combined (T2) → PRE-FLIGHT GATE (refuse on inserts / deletion flood) → distribute to origin
 * tracks (T3) → setTrackWords ×track (T4) → rebuildSequenceAlignment (T5) → PutGet report
 * → new-drift check (T6) → save gate → save (live) unless --dry-run. A save that would add a problem the
 * project did not have is refused, exit 1, on a dry run too; --force saves past the gate's findings
 * and lists them (never past new drift).
 *
 * LIVE by design (the rollup dedup needs the project's stored per-track energies). Edits are
 * live — `descript clone <project>` first if you need safety. `--dry-run` previews without saving.
 * Input is the cleaned combined transcript produced by `descript dump --sequence`.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { writeSequenceSyncMarker } from "../lib/sequence-sync-marker.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { finishWordsEdit } from "./live-edit.js";
import { resolveProjectId, sequenceOrExit } from "./shared.js";
import { keepUnplayableEdits, liftCleanToSTT, distributeToTracks, preflightGate } from "../lib/clean-into-descript.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { FormattedWord, ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { rebuildsForTracks, sequencesWithTrack } from "../lib/track-sequences.js";
import { minutesAndSeconds } from "../lib/utils.js";
import { must } from "../lib/maps.js";

const norm = (s: string) => s.trim().split(/\s+/).join(" ");

export async function main() {
  const { positional, options } = commandFlags({ values: ["sequence", "max-deletions", "min-anchor"], writes: ["report"], booleans: ["dry-run", "allow-discourse", "force"] });
  const [input, typed] = positional;
  const cleanedPath = typed && inputPath(typed);
  if (!input || !cleanedPath) {
    console.error(
      "usage: replace-sequence-transcript <project|uuid> <cleaned-combined.md>\n" +
        "         [--sequence <name>] [--dry-run] [--allow-discourse] [--max-deletions N] [--force]\n" +
        "         [--report <path.md>]\n\n" +
        "Live edit — run `descript clone <project>` first if you need safety. --dry-run previews.\n" +
        "--force saves past the save gate's findings, listing them.\n" +
        "--report writes EVERY unanchorable spot (not the console's first-N sample) with timestamps,\n" +
        "which is what you need to reconcile an out-of-date clean against a re-transcribed project.",
    );
    process.exit(1);
  }
  const dryRun = options["dry-run"] === "true";
  const allowDiscourse = options["allow-discourse"] === "true";
  const { maxDeletions, minAnchorRatio } = orFlagExit(() => ({
    maxDeletions: numFlag(options, "max-deletions", { min: 0, int: true }),
    minAnchorRatio: numFlag(options, "min-anchor", { min: 0, max: 1 }),
  }));

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Loaded "${projectInfo.name}"  ${projectId}`);

  // Roll up the combined from its per-track sources FIRST, so the "before" we diff the clean
  // against is byte-identical to what `dump --sequence` produced (and that you cleaned).
  // Descript's stored combined alignment differs from our rollup by ~1.4% (native-vs-rollup
  // divergence) — diffing against the stored one would mis-read every one of those as an edit.
  const seq0 = sequenceOrExit(project.sequences, options.sequence);
  rebuildSequenceFromTracks(project, seq0);
  const rolled = resolveProject(project.doc);
  const inProject = (p: ResolvedProject) => must(p.sequences.find((s) => s.mediaRef.id === seq0.mediaRef.id), `sequence "${sequenceLabel(seq0)}" after the rebuild`);
  const seq = inProject(rolled);
  const combined = seq.formattedWords;
  const cleaned = fs.readFileSync(cleanedPath, "utf8");

  // A `> Host:` clean carries display NAMES; the lift keys on speakerId. Invert the project's
  // voiceMap (id → name) into a name → id resolver so speaker-format cleans (dump --sequence)
  // route back onto the right stream. An unmapped label falls through to itself (a raw id).
  const nameToId = new Map<string, string>();
  for (const [id, name] of rolled.voiceMap.byId) nameToId.set(name.trim().toLowerCase(), id);
  const resolveSpeaker = (label: string) => nameToId.get(label.trim().toLowerCase());

  // T2 — lift the clean onto the current combined; an edit whose words would land in a silence is
  // kept back here, so the gate, the report and the skipped list below all see it.
  const lift = keepUnplayableEdits(liftCleanToSTT(combined, cleaned, { resolveSpeaker }), seq);
  const s = preflightGate(lift, { allowDiscourse, maxDeletions, minAnchorRatio });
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
    const speakerOf = (w: FormattedWord | undefined) =>
      (w?.speaker?.speakerId && rolled.voiceMap.byId.get(w.speaker.speakerId)) || "?";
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
        return `| ${hhmmss(w?.startTime)} | ${speakerOf(w)} | ${d.sources.map((x) => x.bare).join(" ").replace(/\|/g, "\\|")} |`;
      }),
      ``,
      `## Skipped — ${lift.skipped.length}`,
      ``,
      `Could not be placed: the two runs disagree on WHO spoke (near crosstalk), or a new word would`,
      `fall in a silence. Original text kept. Fix the speaker label in the clean, or hand-fix in Descript.`,
      ``,
      `| time | speaker | before | after | reason |`,
      `|---|---|---|---|---|`,
      ...lift.skipped.map((sk) => {
        const w = sk.sources[0];
        return `| ${hhmmss(w?.startTime)} | ${speakerOf(w)} | \`${sk.sources.map((x) => x.bare).join(" ").replace(/\|/g, "\\|")}\` | \`${sk.after.join(" ").replace(/\|/g, "\\|")}\` | ${sk.reason} |`;
      }),
      ``,
    ];
    fs.writeFileSync(options.report, L.join("\n"));
    console.log(
      `Report: ${options.report} — ${lift.unsupported.length} inserts, ${lift.deletions.length} deletions, ${lift.skipped.length} skipped`,
    );
  }
  if (lift.skipped.length > 0) {
    console.warn(`⚠ ${lift.skipped.length} change(s) SKIPPED (kept original — could not be safely placed):`);
    for (const sk of lift.skipped.slice(0, 12)) {
      console.warn(`    "${sk.sources.map((x) => x.bare).join(" ")}" → "${sk.after.join(" ")}"  (${sk.reason})`);
    }
    console.warn(`    → these spots keep their original text; hand-fix in Descript or handle at the compose stage.`);
  }
  if (!s.ok) {
    for (const e of s.errors) console.error(`✗ ${e}`);
    store.discard(projectId);
    process.exit(1);
  }

  // T3 — route each cleaned word to its origin track (throws on a cross-speaker cell).
  let updates;
  try {
    updates = distributeToTracks(lift, seq);
  } catch (e) {
    console.error(`✗ distribute: ${(e as Error).message}\n  (a cleaned cell's audio spans both speakers — not a clean. Fix the transcript or re-dump.)`);
    store.discard(projectId);
    process.exit(1);
  }

  // T4 + T5 — write each track wholesale, then roll up EVERY sequence built on an edited source.
  // A source ref can back more than one sequence (shared layer 1 — see docs/document-format.md);
  // rebuilding only the picked sequence would leave siblings stale (their combined + comps drift
  // against the corrected source). Fan the rollup out to all affected sequences.
  const editedRefs = new Set(updates.map((u) => u.trackMediaRefId));
  const affectedSeqs = sequencesWithTrack(rolled, editedRefs);
  if (affectedSeqs.length > 1) {
    console.log(
      `Note: edited source(s) back ${affectedSeqs.length} sequences — rebuilding all: ` +
        affectedSeqs.map((s) => `"${sequenceLabel(s) || s.mediaRef.id.slice(0, 8)}"`).join(", "),
    );
  }
  const edits: Edit[] = [
    ...updates.map((u) => setTrackWordsEdit(u.track, u.words)),
    ...rebuildsForTracks(rolled, editedRefs),
  ];
  const result = applyEdits(rolled, edits);

  // PutGet — combined'' vs the clean (exact only for a dump-aligned clean). Strip `> speaker:`
  // labels + blockquote markers from the clean first, so a speaker-format clean compares on WORDS
  // (the flat re-render carries no labels); otherwise the labels alone would read as a difference.
  const stripLabels = (s: string) => s.replace(/^>\s*[A-Za-z][\w'’ .-]*?:\s?/gm, "").replace(/^>\s?/gm, "");
  const after = renderFormattedWords(inProject(result).formattedWords);
  const putGet = norm(after) === norm(stripLabels(cleaned));
  console.log(`PutGet (combined'' == clean): ${putGet ? "✅ exact" : "≈ differs (expected unless the clean is dump-aligned)"}`);

  const saved = await finishWordsEdit({ store, projectId, before: rolled, project: result, apply: !dryRun, toSave: "run without --dry-run to save", force: "force" in options });
  if (!saved) return;
  console.log(`\n✅ Committed to "${projectInfo.name}" (live).`);
  const marker = writeSequenceSyncMarker(cleanedPath, fs.readFileSync(cleanedPath, "utf-8"), { project: projectId, projectName: projectInfo.name, op: "replace-sequence-transcript" });
  if (marker) console.log(`Sync marker: ${marker} (episode_status Phase 5 "push" reads it)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e: Error) => {
    console.error(`Fatal: ${e.message}`);
    process.exit(1);
  });
}
