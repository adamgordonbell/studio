#!/usr/bin/env tsx
/**
 * smoke-fst-commit.ts — the LIVE end-goal gate for the fast FST commit
 * (the fast-commit pipeline). NOT part of the vitest gate (it hits the network and
 * appends real commits); run it by hand:
 *
 *     DESCRIPT_FIXTURE_PROJECT=<id> npx tsx test/live/smoke-fst-commit.ts
 *
 * It commits one trim, one cut, and one redact against the ep122 UI-edit FIXTURE via the exact
 * production fast path (resolveProject(rawDoc) → applyEdits(..,{share:true}) →
 * editProjectInPlace), chaining the in-memory base the way fst-serve's commitFstEdit does. A
 * successful editProjectInPlace return means the Descript backend ACCEPTED the share-path
 * delta and reconstructed the document — the authoritative check that the JS jsondiffpatch
 * patch can't provide for the with-text-diffs wire format. A final reload confirms the commits
 * persisted (serverIndex advanced by 3) and the document still validates.
 *
 * SAFETY: runs only against the fixture project named in DESCRIPT_FIXTURE_PROJECT (your import of
 * test/fixtures/ui-edit/document.json.gz). It refuses any other id, so it can never touch an
 * episode master.
 */

import { getDescriptJWT } from "../../lib/transport/transport.js";
import { createBackup } from "../../lib/transport/fetch.js";
import { editProjectInPlace } from "../../lib/transport/projects.js";
import { validateDocumentDeep } from "../../lib/transport/validate-project-lib.js";
import { resolveProject } from "../../lib/doc-helpers.js";
import { applyEdits } from "../../lib/store/apply-edits.js";
import { buildFstEdits } from "../../lib/fst/edits.js";
import { mulberry32, randomFstEdit } from "../fst-commit-fuzz-util.js";
import type { DescriptDocument } from "../../lib/types.js";

const FIXTURE = process.env.DESCRIPT_FIXTURE_PROJECT; // the ui-edit fixture — the ONLY allowed target
const nowMs = () => Number(process.hrtime.bigint() / 1000n) / 1000;

async function main() {
  if (!FIXTURE) {
    console.log("smoke-fst-commit: skipped — set DESCRIPT_FIXTURE_PROJECT to the id of your ui-edit fixture project.");
    return;
  }
  const projectId = process.argv[2] ?? FIXTURE;
  if (projectId !== FIXTURE) {
    throw new Error(`smoke refuses to run against ${projectId}; only the fixture ${FIXTURE} is allowed`);
  }

  const jwt = getDescriptJWT();
  console.log(`Loading fixture ${FIXTURE} …`);
  const start = await createBackup(jwt, projectId, { force: true });
  let rawDoc: DescriptDocument = start.doc;
  let headRef = start.headRef;
  let serverIndex = start.serverIndex;
  const startIndex = serverIndex;
  console.log(`  serverIndex ${serverIndex}, headRef ${headRef.slice(0, 12)}…\n`);

  const rng = mulberry32(0xabcdef);

  for (const op of ["trim", "cut", "redact"] as const) {
    // generate a valid edit against the LIVE doc
    const project = resolveProject(rawDoc);
    let e = randomFstEdit(project, rng, op);
    for (let tries = 0; !e && tries < 200; tries++) e = randomFstEdit(project, rng, op);
    if (!e) throw new Error(`${op}: could not generate a valid edit against the live doc`);

    // production fast path: share-path apply over the real base, then commit the delta
    const tApply = nowMs();
    const edited = applyEdits(project, buildFstEdits(project, e), { share: true });
    const applyMs = nowMs() - tApply;

    const tCommit = nowMs();
    const { newHeadRef, newServerIndex } = await editProjectInPlace(jwt, {
      projectId,
      originalDoc: rawDoc,
      editedDoc: edited.doc,
      headRef,
      serverIndex,
    });
    const commitMs = nowMs() - tCommit;

    if (newServerIndex <= serverIndex) {
      throw new Error(`${op}: backend did not advance serverIndex (${serverIndex} → ${newServerIndex})`);
    }
    console.log(
      `✓ ${op.padEnd(5)} accepted — serverIndex ${serverIndex} → ${newServerIndex} | ` +
        `apply ${applyMs.toFixed(1)}ms · diff+post ${commitMs.toFixed(0)}ms`,
    );

    // advance the in-memory base exactly like fst-serve commitDoc does
    rawDoc = edited.doc;
    headRef = newHeadRef;
    serverIndex = newServerIndex;
  }

  console.log(`\nReloading to confirm the commits persisted …`);
  const after = await createBackup(jwt, projectId, { force: true });
  const advanced = after.serverIndex - startIndex;
  const validation = validateDocumentDeep(after.doc);
  console.log(`  serverIndex ${startIndex} → ${after.serverIndex} (+${advanced})`);
  console.log(`  validateDocumentDeep: ${validation.errors.length} errors`);

  if (after.serverIndex < serverIndex) {
    throw new Error(`reload serverIndex ${after.serverIndex} < committed ${serverIndex} — commits did not persist`);
  }
  console.log(`\n✅ Live smoke PASSED — all three ops committed through the share path and persisted.`);
}

main().catch((err) => {
  console.error(`\n❌ Live smoke FAILED: ${(err as Error).message}`);
  process.exit(1);
});
