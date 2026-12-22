#!/usr/bin/env tsx
/**
 * delete-composition.ts — Remove a composition from a live Descript project.
 *
 * Usage:
 *   descript delete-composition <project-id-or-url> <composition-name>
 *   descript delete-composition <composition-name>                  # interactive picker
 */

import { parseProjectId } from "../lib/descript-api.js";
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { cname } from "../lib/pick-comp.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ booleans: ["force", ...GATE_FLAGS] });
  const force = "force" in options;

  if (positional.length === 0) {
    console.error("Usage: descript delete-composition <project-id-or-url> <composition-name>");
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
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: false, force: force });

  console.log("\n2. Fetching project...");
  const store = new ProjectStore(jwt);
  // share: true — deleteComposition is immer-safe. Fast commit.
  const { project, projectInfo } = await store.load(projectId, { force, share: true });

  const target = compositionOrExit(project.compositions, compositionName);
  const deleted = cname(target);

  console.log(`\n3. Deleting composition "${deleted}" (${target.taus.length} taus)...`);
  const updated = applyEdits(project, [
    { type: "deleteComposition", compositionId: target.composition.id },
  ], { share: true });

  console.log(`\n4. Saving...`);
  await store.save(projectId, updated, { force, note: { ops: ["delete-composition"] } });

  console.log(`Project: ${projectInfo.name}`);
  console.log(`Deleted "${deleted}".`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
