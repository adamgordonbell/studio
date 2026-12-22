#!/usr/bin/env tsx
/**
 * delete-sequence.ts — retire a sequence from a live project: the inverse of `add-sequence`.
 * DRY RUN unless --apply.
 *
 *   descript delete-sequence <project> <sequence name> [--apply] [--force]
 *
 * What goes (lib/delete-sequence.ts): the sequence's combined media ref (and its entry in the
 * "Sequences" folder), its combined transcript (and its root-media-folder entry), and its own
 * track scenes — the objects add-sequence / the app's CREATE_SEQUENCE make, nothing else.
 * What stays: the recordings (raw media refs, their per-file transcripts, the voices), which are
 * shared with every other sequence over them; every other sequence, composition and folder.
 *
 * The name must match a sequence EXACTLY (its label or combined-transcript name, case ignored),
 * or be its combined ref id: "adam and don" never picks "adam and don fresh". Refused when it
 * names none or several, and when anything still plays the sequence — the compositions (or
 * pins) citing it are listed; delete those first with `delete-composition`.
 *
 * The dry run prints the plan, the twin groups before/after, the self-checks (no other object
 * changed; no id of a removed object left anywhere in the document) and THE SAVE GATE
 * (`ProjectStore.gate`: structural validation + the save lints); exit 1 when any of them fails,
 * in either mode. --apply saves one commit through ProjectStore (pre-save backup in
 * descript/backups/, note `studio: delete-sequence`). --force loads a document that fails
 * structural validation; it does NOT force the save. The return gate runs first, as for every
 * command that applies changes (--no-return-gate skips it).
 *
 * Not touched: local state keyed by the project (.labels/, .fst-resolved/) — labels are per
 * recording, so the survivor's tracks keep theirs.
 */

import { commandFlags, GATE_FLAGS } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { deleteSequence, planDeleteSequence } from "../lib/delete-sequence.js";
import { finishLiveEdit } from "./live-edit.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";
import { formatTimeTenths } from "../lib/utils.js";

const USAGE = "Usage: descript delete-sequence <project> <sequence name> [--apply] [--force]";

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ booleans: ["apply", "force", ...GATE_FLAGS] });
  const apply = "apply" in options;
  const force = "force" in options;
  const [input, ...rest] = positional;
  const name = rest.join(" ");
  if (!input || !name) {
    console.error(USAGE);
    process.exit(1);
  }

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  // share: the commit then records only the removals (lib/delete-sequence.ts, deleteSequence).
  const { project: loaded, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}" (${loaded.sequences.length} sequence(s), ${loaded.compositions.length} composition(s))`);

  console.log(`\n3. Planning...`);
  let plan;
  try {
    plan = planDeleteSequence(loaded, name);
  } catch (e) {
    store.discard(projectId);
    console.error(`   Refused: ${(e as Error).message}`);
    process.exit(1);
  }
  const label = (id: string) => `"${loaded.doc.mediaLibrary.mediaRefs.find((r) => r.id === id)?.displayName ?? id.slice(0, 8)}"`;
  console.log(`   Sequence: "${plan.sequence.label}" (${plan.sequence.refId}), ${formatTimeTenths(plan.sequence.duration)}`);

  if (plan.citers.length > 0) {
    store.discard(projectId);
    console.error(`   Refused: the sequence is still used by:`);
    for (const c of plan.citers) console.error(`     ${c.kind} "${c.name || c.id}" (${c.id}) — ${c.clips} clip(s)${c.cardLayers > 0 ? `, ${c.cardLayers} card layer(s) showing one of its tracks` : ""}`);
    console.error(`   Delete those first (descript delete-composition), then run this again.`);
    process.exit(1);
  }

  console.log(`\n   GOES:`);
  console.log(`     combined media ref ${plan.ref.id} — ${plan.ref.alignmentWords} alignment words, ${plan.ref.alignmentSourceRuns} alignmentSource runs`);
  for (const t of plan.transcripts) console.log(`     combined transcript "${t.name}" ${t.id}`);
  for (const s of plan.scenes) console.log(`     track scene "${s.name}" ${s.id} — ${s.clips} clip(s), plays ${s.rawRefIds.map(label).join(", ")}`);
  for (const f of plan.folderEntries) console.log(`     folder entry ${f}`);
  console.log(`   STAYS:`);
  for (const r of plan.recordings) {
    const also = r.alsoIn.length > 0 ? `also played by ${r.alsoIn.map((x) => `"${x}"`).join(", ")}` : "WARNING: no other sequence plays it afterwards (kept anyway)";
    console.log(`     recording "${r.name}" ${r.id} — ${also}`);
  }
  console.log(`     every other sequence, composition, voice and folder`);

  let result;
  try {
    result = deleteSequence(loaded, plan, { share: true });
  } catch (e) {
    store.discard(projectId);
    console.error(`   Refused: ${(e as Error).message}`);
    process.exit(1);
  }
  const twins = (gs: string[][]) => (gs.length === 0 ? "none" : gs.map((g) => g.map(label).join(" + ")).join("; "));
  console.log(`\n   Twin sequences: before ${twins(plan.twinsBefore)} → after ${twins(result.twinsAfter)}`);
  console.log(`   Self-check: other objects changed: ${result.changed.length === 0 ? "none" : result.changed.join(", ")}`);
  console.log(`   Self-check: references left to removed ids: ${result.dangling.length === 0 ? "none" : ""}`);
  for (const d of result.dangling) console.log(`     ${d}`);

  const saved = await finishLiveEdit({
    store, projectId, project: result.project, apply, step: 4,
    note: { ops: ["delete-sequence"] },
    refusals: [
      ...(result.changed.length > 0 ? ["self-check: other objects changed"] : []),
      ...(result.dangling.length > 0 ? ["self-check: references left to removed ids"] : []),
    ],
  });
  if (!saved) return;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`Sequence "${plan.sequence.label}" deleted.`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
