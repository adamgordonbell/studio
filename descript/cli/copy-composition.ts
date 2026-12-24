#!/usr/bin/env tsx
/**
 * copy-composition.ts — Copy a composition within a live Descript project.
 *
 * Usage:
 *   descript copy-composition <project> <composition-name> [--name "new name"]
 *   descript copy-composition <composition-name>                      # interactive picker
 */

import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, projectAndComposition, resolveProjectId } from "./shared.js";
import { computeCopyCompositionEdits } from "../lib/copy-composition-edits.js";
import { cname } from "../lib/pick-comp.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { afterSave } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { EXIT, runMain } from "./exit.js";

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { positional, options } = commandFlags("copy-composition", { values: ["name"], booleans: ["force", ...GATE_FLAGS] });
  const force = options.force === "true";
  const newName = options.name;

  if (positional.length === 0) {
    console.error("Usage: descript copy-composition <project> <composition-name> [--name \"new name\"]");
    console.error("       descript copy-composition <composition-name>  (interactive project picker)");
    process.exit(EXIT.error);
  }

  const { projectInput, compositionName } = projectAndComposition(positional);

  // 1-2. Auth + resolve project ID
  const { jwt, projectId } = await resolveProjectId(projectInput);

  // 3. Fetch project
  console.log("\n2. Fetching project...");
  const { store, project, projectInfo, target: { edits, stats } } = await openLive(jwt, projectId, {
    apply: true, force, share: true,
    resolve: (p) => {
      const copy = computeCopyCompositionEdits(p, cname(compositionOrExit(p.compositions, compositionName)), newName);
      // Everything that tells compositions apart goes by name (the episode's data.toml, the
      // stage, build --replace): two with one name cannot be told apart, so one is never made.
      if (p.compositions.some((c) => c.composition.name === copy.stats.newComposition)) {
        throw new Error(`A composition named "${copy.stats.newComposition}" already exists: pick another --name.`);
      }
      return copy;
    },
  });

  console.log(`\n3. Copying composition...`);
  console.log(`   Source: "${stats.sourceComposition}"`);
  console.log(`   Copy:   "${stats.newComposition}"`);

  const updated = applyEdits(project, edits, { share: true });

  // 4. Save via ProjectStore
  console.log(`\n4. Saving...`);
  const before = store.loaded(projectId);
  const saved = await store.save(projectId, updated, { force, note: { ops: ["copy-composition"] } });
  afterSave({ projectId, project: updated, wayBack: `delete the copy: descript delete-composition ${projectId} "${stats.newComposition}"` }, before, saved);

  console.log(`Project: ${projectInfo.name}`);
  console.log(`Composition "${stats.newComposition}" created`);
}

runMain(main);
