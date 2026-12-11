#!/usr/bin/env tsx
/**
 * smoke-batch-commit.ts — LIVE end-to-end check of the BATCH-op share path
 * (the fast-commit pipeline): ProjectStore.load({ share: true }) → applyEdits({share:true})
 * → ProjectStore.save → editProjectInPlace. This is the exact path silence/apply-effects/
 * remove-continuers/build/delete-composition now take. NOT in the vitest gate
 * (network + real commit); run by hand against a DISPOSABLE clone:
 *
 *     npx tsx test/live/smoke-batch-commit.ts <projectId>
 *
 * SAFETY: refuses any project whose id starts with an entry of DESCRIPT_PROTECTED_PROJECTS (a
 * comma-separated denylist of your masters' ids or id prefixes). Exercises a setSceneEffects edit (one of
 * the three handlers the batch rollout newly shares) so it needs no audio/LLM input.
 */

import { ProjectStore } from "../../lib/store/project-store.js";
import { createBackup } from "../../lib/transport/fetch.js";
import { validateDocumentDeep } from "../../lib/transport/validate-project-lib.js";
import { applyEdits } from "../../lib/store/apply-edits.js";
import { getDescriptJWT } from "../../lib/transport/transport.js";
import type { Edit } from "../../lib/store/types.js";

const MASTERS = (process.env.DESCRIPT_PROTECTED_PROJECTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const nowMs = () => Number(process.hrtime.bigint() / 1000n) / 1000;

async function main() {
  const projectId = process.argv[2];
  if (!projectId) throw new Error("usage: smoke-batch-commit.ts <projectId>");
  if (MASTERS.some((m) => projectId.startsWith(m))) throw new Error(`refusing to edit master ${projectId}`);

  const jwt = getDescriptJWT();
  const store = new ProjectStore(jwt);

  // share: true — the batch-op fast path under test.
  const { project } = await store.load(projectId, { force: true, share: true });
  const before = await createBackup(jwt, projectId, { force: true });
  const startIndex = before.serverIndex;

  const sceneId = (project.doc.sequenceScenes ?? [])[0]?.id;
  if (!sceneId) throw new Error("no sequence scene to edit");
  const edits: Edit[] = [{ type: "setSceneEffects", sceneId, effects: [] }];

  const tApply = nowMs();
  const updated = applyEdits(project, edits, { share: true });
  const applyMs = nowMs() - tApply;

  const tSave = nowMs();
  await store.save(projectId, updated, { force: true }); // diffs the SHARED base → fast
  const saveMs = nowMs() - tSave;

  const after = await createBackup(jwt, projectId, { force: true });
  const validation = validateDocumentDeep(after.doc);
  console.log(
    `\n✓ batch setSceneEffects committed via share path — serverIndex ${startIndex} → ${after.serverIndex} | ` +
      `apply ${applyMs.toFixed(1)}ms · save(diff+post) ${saveMs.toFixed(0)}ms | validate ${validation.errors.length} errors`,
  );
  if (after.serverIndex <= startIndex) throw new Error("backend did not advance serverIndex");
  console.log(`✅ Batch share-path smoke PASSED.\n`);
}

main().catch((err) => {
  console.error(`\n❌ Batch smoke FAILED: ${(err as Error).message}`);
  process.exit(1);
});
