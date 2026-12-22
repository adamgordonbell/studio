#!/usr/bin/env tsx
/**
 * repair-timings.ts — heal DEGENERATE WORD TIMINGS already baked into a live project.
 *
 *   descript repair-timings <project|uuid> [--dry-run] [--force]
 *
 * A past lift (or upstream STT) can leave packed runs — many words confined to a fraction of a
 * second (observed: "and then we went back to the start again No" = 10 words in 0.19s) — which
 * poison every downstream gap computation (matcher gap rules, seam bridges, verify). Re-running
 * `replace-sequence-transcript` can't fix them: the current text diffs as all-equal, so the bad
 * times are preserved. This command applies `repairDegenerateTimings` directly to each track's
 * words (source time, one speaker per track), then rolls up the affected sequences.
 *
 * LIVE by design — `descript clone <project>` first if you need safety. --dry-run previews.
 * The save gate refuses a save that would add a problem the project did not have (exit 1, on a dry
 * run too); --force saves past it and lists what it found. New drift is always refused.
 */
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags } from "./flags.js";
import { finishLiveEdit } from "./live-edit.js";
import { resolveProjectId } from "./shared.js";
import { repairDegenerateTimings, type OccupiedInterval, type TimingRepair } from "../lib/clean-into-descript.js";
import { remapToSequenceTime, seqTimeToSourceTime } from "../lib/resolve-formatted-words.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { validateDrift } from "../lib/validate-drift.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit, unplayedWords } from "../lib/recording-words.js";
import type { ResolvedSequence, ResolvedTrack } from "../lib/types.js";
import { rebuildsForTracks } from "../lib/track-sequences.js";
import { formatTimeHundredths } from "../lib/utils.js";

function driftKey(d: string): string {
  const m = /Scene "(.*?)" tau (\w+)/.exec(d);
  return m ? `${m[1]}::${m[2]}` : d;
}

/** Each track's packed runs repaired: source time, and a track is one speaker, so its neighbours
 *  bound the window. Tracks with nothing to repair are left out. */
export function repairTrackTimings(seq: ResolvedSequence): { track: ResolvedTrack; repairs: TimingRepair[]; edit: Edit }[] {
  const out: { track: ResolvedTrack; repairs: TimingRepair[]; edit: Edit }[] = [];
  for (const track of seq.tracks) {
    // The OTHER tracks' words, expressed in THIS track's source clock — the spread must never
    // land on them (the rollup dedup keeps one speaker per time slice; see repairDegenerateTimings).
    // Nor on this recording's own words that no clip plays: those stay where they are.
    const thisTaus = track.scene.timeline.superTau.taus;
    const occupied: OccupiedInterval[] = unplayedWords(track).map((w) => ({ start: w.startTime, end: w.endTime }));
    for (const other of seq.tracks) {
      if (other.mediaRef.id === track.mediaRef.id) continue;
      for (const w of remapToSequenceTime(other.formattedWords, other.scene.timeline.superTau.taus)) {
        const s = seqTimeToSourceTime(w.startTime, thisTaus);
        const e = seqTimeToSourceTime(w.endTime, thisTaus);
        if (s !== null && e !== null && e > s) occupied.push({ start: s, end: e });
      }
    }
    const { words, repairs } = repairDegenerateTimings(track.formattedWords, occupied);
    if (repairs.length > 0) out.push({ track, repairs, edit: setTrackWordsEdit(track, words) });
  }
  return out;
}

async function main() {
  const { positional, options } = commandFlags({ booleans: ["dry-run", "force"] });
  const [input] = positional;
  if (!input) {
    console.error("usage: repair-timings <project|uuid> [--dry-run] [--force]");
    process.exit(1);
  }
  const dryRun = options["dry-run"] === "true";

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Loaded "${projectInfo.name}"  ${projectId}`);
  const rolled = resolveProject(project.doc);

  const seq = rolled.sequences.find((s) => s.tracks.length >= 2) ?? rolled.sequences[0];
  const edits: Edit[] = [];
  let totalRuns = 0;
  for (const { track, repairs, edit } of repairTrackTimings(seq)) {
    totalRuns += repairs.length;
    console.log(`\nTrack "${track.mediaRef.name ?? track.mediaRef.id.slice(0, 8)}": ${repairs.length} packed run(s)`);
    for (const r of repairs) {
      console.log(
        `  @${formatTimeHundredths(r.before[0])}  ${r.count}w in ${(r.before[1] - r.before[0]).toFixed(2)}s → ` +
          `${formatTimeHundredths(r.after[0])}-${formatTimeHundredths(r.after[1])} (${(r.after[1] - r.after[0]).toFixed(2)}s): "${r.text.slice(0, 60)}"`,
      );
    }
    edits.push(edit);
  }

  if (edits.length === 0) {
    console.log("No degenerate runs found — nothing to repair.");
    store.discard(projectId);
    return;
  }

  // Roll up every sequence built on an edited source (shared layer 1 — see document-format.md).
  const editedRefs = new Set(edits.map((e) => (e as { trackMediaRefId: string }).trackMediaRefId));
  edits.push(...rebuildsForTracks(rolled, editedRefs));

  const baselineKeys = new Set(validateDrift(rolled).map(driftKey));
  const result = applyEdits(rolled, edits);
  const newDrift = validateDrift(result).filter((d) => !baselineKeys.has(driftKey(d)));
  if (newDrift.length > 0) {
    console.error(`✗ ${newDrift.length} NEW drift issue(s) after rollup — refusing to save. First: ${newDrift[0]}`);
    store.discard(projectId);
    process.exit(1);
  }
  console.log(`\n${totalRuns} run(s) repaired across ${editedRefs.size} track(s); rollup clean (no new drift).`);

  const saved = await finishLiveEdit({ store, projectId, project: result, apply: !dryRun, toSave: "run without --dry-run to save", forcePastGate: "force" in options, oldFindingsOk: true });
  if (!saved) return;
  console.log(`✅ Committed to "${projectInfo.name}" (live).`);
}

if (process.argv[1]?.endsWith("repair-timings.ts")) {
  main().catch((e: Error) => {
    console.error(`Fatal: ${e.message}`);
    process.exit(1);
  });
}
