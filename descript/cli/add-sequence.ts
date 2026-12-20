#!/usr/bin/env tsx
/**
 * add-sequence.ts — a new sequence in an existing project, from recordings already in it: no
 * upload, no transcription. DRY RUN unless --apply.
 *
 *   descript add-sequence <project> <new sequence name> --from <existing sequence> [--apply] [--force]
 *
 * --from names the sequence whose recordings the new one plays (exactly one: an exact name, else
 * the only one containing it). The new sequence has one track per recording those tracks play,
 * in the same order and with the same speakers, and each new track plays its whole file from 0
 * at speed 1: whatever was done to the old tracks (cuts, spacers, mutes, shifts, effects) is not
 * carried over. The words are the recordings' own (their alignment is shared, not copied).
 *
 * What it writes (lib/add-sequence.ts, the code `create` runs for fresh uploads):
 *   - the track scenes, the combined ref (in the "Sequences" folder) and the combined transcript
 *     (in the root media folder);
 *   - the combined alignment, alignmentSource and text, rolled up from the new tracks by
 *     rebuildSequenceFromTracks under the current roll-up rule;
 *   - the tracks' speaker-change breaks made spaces (lint track-speaker-change-break's fix):
 *     the roll-up writes those breaks in the sequence text itself;
 *   - a composition named after the sequence: one clip over the whole of it (what the crosstalk
 *     tools detect on).
 * Nothing already in the project changes; the command refuses if anything would.
 *
 * Refuses a name a sequence or composition already has, and a --from that names no sequence or
 * several. The dry run prints the plan and THE SAVE GATE (`ProjectStore.gate`), the code that
 * decides whether `save` commits; exit 1 when the gate fails, in either mode. --force loads a
 * document that fails structural validation; it does NOT force the save. The return gate runs
 * first, as for every command that applies changes (--no-return-gate skips it).
 *
 * The commit note is `studio: add-sequence`. It carries no `rollup-<n>`: that word says the
 * project's whole sequence text was rebuilt under rule n (lib/episode/rollup-version.ts), and
 * this leaves the other sequences as they were. The new sequence's text is the current rule's
 * roll-up of its tracks, so the return gate finds it equal to ours.
 */

import crypto from "node:crypto";

import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { addSequence, planAddSequenceFrom } from "../lib/add-sequence.js";
import { sequenceLabel } from "../lib/doc-helpers.js";
import { ROLLUP_VERSION } from "../lib/resolve-formatted-words.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

const USAGE = "Usage: descript add-sequence <project> <new sequence name> --from <existing sequence> [--apply] [--force]";

const mmss = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["from"]);
  const apply = "apply" in options;
  const force = "force" in options;
  const [input, name] = positional;
  if (!input || !name || !options.from) {
    console.error(USAGE);
    process.exit(1);
  }

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  const { project: loaded, projectInfo } = await store.load(projectId, { force });
  console.log(`   Project: "${projectInfo.name}" (${loaded.sequences.length} sequence(s), ${loaded.compositions.length} composition(s))`);

  console.log(`\n3. Planning...`);
  let plan, added;
  try {
    plan = planAddSequenceFrom(loaded, { name, from: options.from });
    added = addSequence(loaded, { ...plan.spec, mintId: () => crypto.randomUUID() }, { stripSpeakerChangeBreaks: true });
  } catch (e) {
    store.discard(projectId);
    console.error(`   Refused: ${(e as Error).message}`);
    process.exit(1);
  }
  const seq = added.sequence;
  console.log(`   New sequence: "${plan.spec.name}" from "${sequenceLabel(plan.from)}" — ${plan.tracks.length} track(s), ${mmss(seq.mediaRef.audio?.duration ?? 0)}`);
  plan.tracks.forEach((t, i) => {
    console.log(`     ${i + 1}. "${t.name}"  speaker ${t.speaker ? `"${t.speaker}"` : "(none)"}  ref ${t.mediaRefId.slice(0, 8)} ${t.file}  ${mmss(t.duration)} (whole file, speed 1)`);
  });
  console.log(`   Roll-up (rule ${ROLLUP_VERSION}): ${seq.formattedWords.length} words, ${added.text.length} characters of sequence text`);
  const stripped = Object.entries(added.strippedBreaks);
  if (stripped.length > 0) console.log(`   Speaker-change breaks made spaces on the new tracks: ${stripped.map(([n, k]) => `"${n}" ${k}`).join(", ")}`);
  console.log(`   Composition: "${added.composition.compositionName}" — one clip over the whole sequence (${mmss(added.composition.duration)})`);
  console.log(`   Already in the project: untouched (${loaded.sequences.length} sequence(s), ${loaded.compositions.length} composition(s))`);
  if (added.normalized.length > 0) {
    console.log(`   Note: any save here also gives ${added.normalized.length} existing object(s) the start card every composition must have (${added.normalized.join(", ")})`);
  }
  for (const t of plan.tracks.filter((x) => x.drifted)) {
    console.log(`   Warning: "${t.name}": the recording's own transcript does not pair with its words; the raw words stand in for its text.`);
  }
  if (plan.tracks.some((t) => t.video)) {
    console.log(`   Warning: the --from tracks carry a picture; the new tracks and composition are audio only (\`descript set-video\` afterwards).`);
  }

  console.log(`\n4. Save gate...`);
  const gate = store.gate(projectId, added.project);
  if (gate.length === 0) {
    console.log(`   clean — no structural errors, no new tau-text-drift`);
  } else {
    console.log(`   ✗ ${gate.length} finding(s) — ProjectStore.save would refuse this:`);
    for (const g of gate) console.log(`     ${g}`);
  }

  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run — pass --apply to save)`);
    if (gate.length > 0) process.exit(1);
    return;
  }
  if (gate.length > 0) {
    store.discard(projectId);
    console.error(`\nNot saved: the save gate failed (above). --force does not bypass the gate.`);
    process.exit(1);
  }

  console.log(`\n5. Saving live edit...`);
  await store.save(projectId, added.project, { note: { ops: ["add-sequence"] } });
  console.log(`\n--- Done (live edit) ---`);
  console.log(`Sequence "${plan.spec.name}" and composition "${added.composition.compositionName}" added.`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
