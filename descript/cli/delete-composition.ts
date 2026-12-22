#!/usr/bin/env tsx
/**
 * delete-composition.ts — Remove a composition from a live Descript project.
 *
 * Usage:
 *   descript delete-composition <project-id-or-url> <composition-name> [--dry-run] [--yes] [--force]
 *   descript delete-composition <composition-name>                  # interactive picker
 *
 * Prints what goes with it: clips, markers, cards, and pinned layers (with the scenes only it plays).
 * --dry-run stops there, after the save gate. A name that is not exactly the composition's (a part
 * of it, another case) deletes nothing without --yes. --force loads a project with structural
 * errors, and saves past the gate's findings, listing them.
 */

import { parseProjectId } from "../lib/descript-api.js";
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { cname } from "../lib/pick-comp.js";
import { layersOnlyOn } from "../lib/pinned-scenes.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import type { DescriptDocument, ResolvedComposition } from "../lib/types.js";
import { finishLiveEdit } from "./live-edit.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

/** What deleting `target` removes, one line each. */
function removed(doc: DescriptDocument, { composition, taus }: ResolvedComposition): string[] {
  const { noAudioTrack, cards, pins } = composition.timeline;
  const lines = [`${taus.length} clip(s)`];
  const markers = (noAudioTrack?.components ?? []) as { text?: string }[];
  if (markers.length) lines.push(`${markers.length} marker(s): ${markers.map((m) => JSON.stringify(m.text ?? "")).join(", ")}`);
  if (cards?.components.length) lines.push(`${cards.components.length} card(s)`);
  if (pins?.components.length) {
    const only = layersOnlyOn(doc, composition.id);
    lines.push(`${pins.components.length} pinned layer(s)`);
    for (const p of doc.pinScenes ?? []) if (only.has(p.id)) lines.push(`  layer scene "${p.name ?? "?"}" (${p.id.slice(0, 8)}), played by nothing else`);
    const kept = new Set((pins.components as { sceneId?: string }[]).map((c) => c.sceneId).filter((id) => id && !only.has(id) && doc.pinScenes?.some((p) => p.id === id)));
    if (kept.size) lines.push(`  (${kept.size} layer scene(s) stay: something else plays them)`);
  }
  return lines;
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ booleans: ["force", "dry-run", "yes", ...GATE_FLAGS] });
  const force = "force" in options;
  const dryRun = "dry-run" in options;

  if (positional.length === 0) {
    console.error("Usage: descript delete-composition <project-id-or-url> <composition-name> [--dry-run] [--yes] [--force]");
    console.error("       descript delete-composition <composition-name>   (interactive project picker)");
    process.exit(1);
  }

  let projectInput: string | null;
  let compositionName: string;

  if (positional.length >= 2 && parseProjectId(positional[0])) {
    projectInput = positional[0];
    compositionName = positional.slice(1).join(" ");
  } else {
    projectInput = null;
    compositionName = positional.join(" ");
  }

  const { jwt, projectId } = await resolveProjectId(projectInput);

  console.log("\n2. Fetching project...");
  const store = new ProjectStore(jwt);
  const load = async () => {
    // share: true — deleteComposition is immer-safe. Fast commit.
    const loaded = await store.load(projectId, { force, share: true });
    return { ...loaded, target: compositionOrExit(loaded.project.compositions, compositionName) };
  };
  let { project, projectInfo, target } = await load();
  const deleted = cname(target);
  const unconfirmed = deleted !== compositionName && !("yes" in options);

  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  const verdict = await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: dryRun || unconfirmed, force });
  if (verdict?.action === "reset") ({ project, projectInfo, target } = await load());

  console.log(`\n3. Deleting composition "${deleted}" from "${projectInfo.name}". What goes:`);
  for (const line of removed(project.doc, target)) console.log(`   ${line}`);
  const updated = applyEdits(project, [
    { type: "deleteComposition", compositionId: target.composition.id },
  ], { share: true });

  const saved = await finishLiveEdit({
    store, projectId, project: updated, apply: !dryRun, step: 4, forcePastGate: force,
    toSave: "run without --dry-run to delete it",
    refusals: unconfirmed ? [`"${compositionName}" is not the exact name: it matched "${deleted}". Type the whole name, or pass --yes`] : [],
    note: { ops: ["delete-composition"] },
  });
  if (saved) console.log(`Deleted "${deleted}".`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
