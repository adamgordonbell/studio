#!/usr/bin/env tsx
/**
 * repair-timings.ts — heal DEGENERATE WORD TIMINGS already baked into a live project.
 *
 *   descript repair-timings <project|uuid> [--sequence <name>] [--dry-run] [--force]
 *
 * A past lift (or upstream STT) can leave packed runs — many words confined to a fraction of a
 * second (observed: "and then we went back to the start again No" = 10 words in 0.19s) — which
 * poison every downstream gap computation (matcher gap rules, seam bridges, verify). Re-running
 * `replace-sequence-transcript` can't fix them: the current text diffs as all-equal, so the bad
 * times are preserved. This command applies `repairDegenerateTimings` directly to each track's
 * words (source time, one speaker per track), then rolls up the affected sequences. The tracks are
 * those of --sequence; a project with several sequences needs it (exit 2, listing them).
 *
 * LIVE by design — `descript clone <project>` first if you need safety. --dry-run previews.
 * The save gate refuses a save that would add a problem the project did not have (exit 1, on a dry
 * run too); --force saves past it and lists what it found. New drift is always refused.
 */
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags } from "./flags.js";
import { finishWordsEdit } from "./live-edit.js";
import { resolveProjectId, sequenceOrExit } from "./shared.js";
import { repairTrackTimings } from "../lib/repair-timings.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { Edit } from "../lib/store/types.js";
import { rebuildsForTracks } from "../lib/track-sequences.js";
import { formatTimeHundredths } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";

async function main() {
  const { positional, options } = commandFlags("repair-timings", { values: ["sequence"], booleans: ["dry-run", "force"] });
  const [input] = positional;
  if (!input) {
    console.error("usage: repair-timings <project|uuid> [--sequence <name>] [--dry-run] [--force]");
    process.exit(EXIT.error);
  }
  const dryRun = options["dry-run"] === "true";

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Loaded "${projectInfo.name}"  ${projectId}`);
  const rolled = resolveProject(project.doc);

  const seq = sequenceOrExit(rolled.sequences, options.sequence);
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

  const result = applyEdits(rolled, edits);
  console.log(`\n${totalRuns} run(s) repaired across ${editedRefs.size} track(s).`);

  const saved = await finishWordsEdit({ store, projectId, before: rolled, project: result, apply: !dryRun, toSave: "run without --dry-run to save", force: "force" in options });
  if (!saved) return;
  console.log(`✅ Committed to "${projectInfo.name}" (live).`);
}

if (process.argv[1]?.endsWith("repair-timings.ts")) {
  runMain(main);
}
