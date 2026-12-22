#!/usr/bin/env tsx
/**
 * copy-composition.ts — Copy a composition within a live Descript project.
 *
 * Usage:
 *   descript copy-composition <project-id-or-url> <composition-name> [--name "new name"]
 *   descript copy-composition <composition-name>                      # interactive picker
 */

import { parseProjectId } from "../lib/descript-api.js";
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { computeCopyCompositionEdits } from "../lib/copy-composition-edits.js";
import { cname } from "../lib/pick-comp.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["name"], booleans: ["force", ...GATE_FLAGS] });
  const force = options.force === "true";
  const newName = options.name;

  if (positional.length === 0) {
    console.error("Usage: descript copy-composition <project-id-or-url> <composition-name> [--name \"new name\"]");
    console.error("       descript copy-composition <composition-name>  (interactive project picker)");
    process.exit(1);
  }

  // Resolve project ID and composition name from positional args
  let projectInput: string | null;
  let compositionName: string;

  if (positional.length >= 2) {
    const parsed = parseProjectId(positional[0]);
    if (parsed) {
      projectInput = positional[0];
      compositionName = positional[1];
    } else {
      // Both positional args might be composition name — use picker
      compositionName = positional.join(" ");
      projectInput = null;
    }
  } else {
    compositionName = positional[0];
    projectInput = null;
  }

  // 1-2. Auth + resolve project ID
  const { jwt, projectId } = await resolveProjectId(projectInput);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: false, force: force });

  // 3. Fetch project
  console.log("\n2. Fetching project...");
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force, share: true });

  // 4. Compute edits and apply
  const { edits, stats } = computeCopyCompositionEdits(project, cname(compositionOrExit(project.compositions, compositionName)), newName);
  // Everything that tells compositions apart goes by name (the episode's data.toml, the
  // stage, build --replace): two with one name cannot be told apart, so one is never made.
  if (project.compositions.some((c) => c.composition.name === stats.newComposition)) {
    store.discard(projectId);
    throw new Error(`A composition named "${stats.newComposition}" already exists: pick another --name.`);
  }

  console.log(`\n3. Copying composition...`);
  console.log(`   Source: "${stats.sourceComposition}"`);
  console.log(`   Copy:   "${stats.newComposition}"`);

  const updated = applyEdits(project, edits, { share: true });

  // 5. Save via ProjectStore
  console.log(`\n4. Saving...`);
  await store.save(projectId, updated, { force, note: { ops: ["copy-composition"] } });

  console.log(`Project: ${projectInfo.name}`);
  console.log(`Composition "${stats.newComposition}" created`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
