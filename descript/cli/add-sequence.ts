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
 * before the edit, as for every command that applies changes (--no-return-gate skips it).
 *
 * The commit note is `studio: add-sequence`. It carries no `rollup-<n>`: that word says the
 * project's whole sequence text was rebuilt under rule n (lib/episode/rollup-version.ts), and
 * this leaves the other sequences as they were. The new sequence's text is the current rule's
 * roll-up of its tracks, so the return gate finds it equal to ours.
 */

import { adviceFrom } from "../lib/command-line.js";
import crypto from "node:crypto";

import { commandFlags, GATE_FLAGS } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { addSequence, planAddSequenceFrom } from "../lib/add-sequence.js";
import { sequenceLabel } from "../lib/doc-helpers.js";
import { ROLLUP_VERSION } from "../lib/resolve-formatted-words.js";
import { finishLiveEdit, orRefuse } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { formatTimeTenths } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";

const USAGE = "Usage: descript add-sequence <project> <new sequence name> --from <existing sequence> [--apply] [--force]";

async function main(): Promise<void> {
  const { positional, options } = commandFlags("add-sequence", { values: ["from"], booleans: ["apply", "force", ...GATE_FLAGS] });
  const apply = "apply" in options;
  const force = "force" in options;
  const [input, name] = positional;
  const { from } = options;
  if (!input || !name || !from) {
    console.error(USAGE);
    process.exit(EXIT.error);
  }

  const { jwt, projectId } = await resolveProjectId(input);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  const { store, project: loaded, projectInfo, target: plan } = await openLive(jwt, projectId, {
    apply, force,
    resolve: (p) => orRefuse(() => planAddSequenceFrom(p, { name, from })),
  });
  console.log(`   Project: "${projectInfo.name}" (${loaded.sequences.length} sequence(s), ${loaded.compositions.length} composition(s))`);

  console.log(`\n3. Planning...`);
  const added = orRefuse(() => addSequence(loaded, { ...plan.spec, mintId: () => crypto.randomUUID() }, { stripSpeakerChangeBreaks: true }));
  const seq = added.sequence;
  console.log(`   New sequence: "${plan.spec.name}" from "${sequenceLabel(plan.from)}" — ${plan.tracks.length} track(s), ${formatTimeTenths(seq.mediaRef.audio?.duration ?? 0)}`);
  plan.tracks.forEach((t, i) => {
    console.log(`     ${i + 1}. "${t.name}"  speaker ${t.speaker ? `"${t.speaker}"` : "(none)"}  ref ${t.mediaRefId.slice(0, 8)} ${t.file}  ${formatTimeTenths(t.duration)} (whole file, speed 1)`);
  });
  console.log(`   Roll-up (rule ${ROLLUP_VERSION}): ${seq.formattedWords.length} words, ${added.text.length} characters of sequence text`);
  const stripped = Object.entries(added.strippedBreaks);
  if (stripped.length > 0) console.log(`   Speaker-change breaks made spaces on the new tracks: ${stripped.map(([n, k]) => `"${n}" ${k}`).join(", ")}`);
  console.log(`   Composition: "${added.composition.compositionName}" — one clip over the whole sequence (${formatTimeTenths(added.composition.duration)})`);
  console.log(`   Already in the project: untouched (${loaded.sequences.length} sequence(s), ${loaded.compositions.length} composition(s))`);
  if (added.normalized.length > 0) {
    console.log(`   Note: any save here also gives ${added.normalized.length} existing object(s) the start card every composition must have (${added.normalized.join(", ")})`);
  }
  for (const t of plan.tracks.filter((x) => x.drifted)) {
    console.log(`   Warning: "${t.name}": the recording's own transcript does not pair with its words; the raw words stand in for its text.`);
  }
  if (plan.tracks.some((t) => t.video)) {
    console.log(`   Warning: the --from tracks carry a picture; the new tracks and composition are audio only (${adviceFrom("add-sequence")("set-video", projectId, { flags: { from: "<file.mp4>" } })} afterwards).`);
  }

  if (!(await finishLiveEdit({ store, projectId, project: added.project, apply, step: 4, note: { ops: ["add-sequence"] } }))) return;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`Sequence "${plan.spec.name}" and composition "${added.composition.compositionName}" added.`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

runMain(main);
