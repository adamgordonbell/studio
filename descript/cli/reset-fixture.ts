#!/usr/bin/env tsx
/**
 * reset-fixture.ts — restore the FST UI-edit fixture to its canonical state, in place.
 *
 * The live smoke suite (test/fst-live-smoke.spec.ts) mutates ONE live Descript project
 * ($DESCRIPT_FIXTURE_PROJECT) and reverts each edit via undo. If a run leaves it drifted — a stray redo
 * re-applied an edit permanently, a wedged undo stack, a half-applied edit — the whole suite
 * fails at its precondition gate, which points here. This command replays the canonical
 * document snapshot (test/fixtures/ui-edit/document.json.gz) back onto the live head as ONE
 * CRDT commit, exactly the ad-hoc repair that fixed the last drift, but reproducible.
 *
 * It NEVER creates a new project (the webServer command in playwright.live.config.ts serves
 * the same id); it edits the existing one in place so the fixture id stays valid.
 *
 * The fixture project is yours: import test/fixtures/ui-edit/document.json.gz into your own
 * Descript account once (zip as a .debackup → gen-backup-with-commits → import-with-commits)
 * and export its id as DESCRIPT_FIXTURE_PROJECT.
 *
 * Usage:
 *   npx tsx cli/reset-fixture.ts                 # reset $DESCRIPT_FIXTURE_PROJECT in place
 *   npx tsx cli/reset-fixture.ts --check         # report drift only (no write)
 *   npx tsx cli/reset-fixture.ts --project <id>  # target a different project (must match the
 *                                                # canonical doc's internal projectId)
 *
 * Prerequisites: the Descript desktop app running/recently used (for the auth cookie), and NO
 * fst-serve holding this project open (an in-memory undo stack there would fight this reset —
 * stop it first).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import http from "node:http";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getDescriptJWT, jwtTimeRemaining, createBackup, editProjectInPlace } from "../lib/descript-api.js";
import type { DescriptDocument } from "../lib/types.js";

// The live UI-edit fixture — the same variable playwright.live.config.ts serves.
const DEFAULT_PROJECT = process.env.DESCRIPT_FIXTURE_PROJECT;
// The Playwright suite's server port — probed to warn if a server is holding the fixture open.
const FIXTURE_PORT = 8913;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANONICAL_GZ = path.join(HERE, "..", "test", "fixtures", "ui-edit", "document.json.gz");

const sha1 = (doc: DescriptDocument) => createHash("sha1").update(JSON.stringify(doc)).digest("hex");
const mb = (n: number) => (n / 1024 / 1024).toFixed(2) + " MB";

/** Best-effort probe: is something answering /edit-state on the fixture port? */
function probeServer(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/edit-state", timeout: 500 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  let project = DEFAULT_PROJECT;
  const pIdx = args.indexOf("--project");
  if (pIdx !== -1) {
    if (!args[pIdx + 1]) {
      console.error("--project needs an id");
      process.exit(1);
    }
    project = args[pIdx + 1];
  }
  if (!project) {
    console.error(
      "No fixture project. Set DESCRIPT_FIXTURE_PROJECT to the id of your imported ui-edit fixture, or pass --project <id>.",
    );
    process.exit(1);
  }

  // 1. Load the canonical snapshot.
  if (!fs.existsSync(CANONICAL_GZ)) {
    console.error(`Canonical fixture not found: ${CANONICAL_GZ}`);
    process.exit(1);
  }
  const canonical = JSON.parse(zlib.gunzipSync(fs.readFileSync(CANONICAL_GZ)).toString("utf8")) as DescriptDocument;
  const canonicalProjectId = canonical.projectId;
  console.log(`Canonical: ${CANONICAL_GZ}`);
  console.log(`   internal projectId: ${canonicalProjectId}`);
  console.log(`   compositions: ${canonical.compositions?.length ?? 0}, sha1: ${sha1(canonical).slice(0, 12)}`);

  // 2. Warn if a server is holding the project open (its in-memory undo stack would fight us).
  if (await probeServer(FIXTURE_PORT)) {
    console.warn(
      `\n⚠️  Something is answering on http://127.0.0.1:${FIXTURE_PORT}/edit-state — an fst-serve may be\n` +
        `    holding this project open. STOP it before resetting: its in-memory undo stack can\n` +
        `    re-post edits on top of this reset.\n`,
    );
  }

  // 3. Auth + fetch the live head.
  console.log(`\nAuthenticating...`);
  const jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);
  console.log(`\nFetching live head of ${project} ...`);
  const live = await createBackup(jwt, project, { force: true });
  const liveDoc = live.doc;
  console.log(`   live internal projectId: ${liveDoc.projectId}`);
  console.log(`   live head: ${live.headRef.slice(0, 16)}… (serverIndex ${live.serverIndex})`);
  console.log(`   live sha1: ${sha1(liveDoc).slice(0, 12)}`);

  // 4. Guard: the live doc must be the SAME project the canonical snapshot is of. The internal
  // projectId is embedded in every commit the fixture was imported from, so a mismatch means
  // --project points at an unrelated project — resetting THAT to this fixture would be wrong.
  if (liveDoc.projectId !== canonicalProjectId) {
    console.error(
      `\nABORT: live doc.projectId (${liveDoc.projectId}) != canonical projectId (${canonicalProjectId}).\n` +
        `   The project at ${project} is not the ui-edit fixture. Refusing to overwrite it.`,
    );
    process.exit(1);
  }

  // 5. Align the internal projectId so the diff carries no spurious projectId change (they are
  // already equal after the guard above; this is belt-and-suspenders for a clean delta).
  canonical.projectId = liveDoc.projectId;

  // 6. Drift report / reset. Compare via the canonical serialization (the same JSON the doc
  // hash is taken over) rather than the transport differ — CLI scripts don't reach into
  // transport internals, and editProjectInPlace computes the real CRDT delta itself on write.
  const identical = sha1(liveDoc) === sha1(canonical);
  const liveRec = liveDoc as unknown as Record<string, unknown>;
  const canonRec = canonical as unknown as Record<string, unknown>;
  const changedKeys = identical
    ? []
    : [...new Set([...Object.keys(liveRec), ...Object.keys(canonRec)])].filter(
        (k) => JSON.stringify(liveRec[k]) !== JSON.stringify(canonRec[k]),
      );
  console.log(
    `\nDrift: ${identical ? "NONE — live head already matches canonical" : `${changedKeys.length} top-level key(s) differ: ${changedKeys.join(", ")}`}`,
  );
  console.log(
    `   sha1 live=${sha1(liveDoc).slice(0, 12)}  canonical=${sha1(canonical).slice(0, 12)}  bytes live=${mb(JSON.stringify(liveDoc).length)} canonical=${mb(JSON.stringify(canonical).length)}`,
  );

  if (check) {
    console.log(
      `\n--check: ${identical ? "no drift — nothing to reset." : "DRIFT DETECTED — run without --check to reset."}`,
    );
    process.exit(identical ? 0 : 1);
  }

  if (identical) {
    console.log(`\nNothing to reset — the live head is already canonical.`);
    return;
  }

  // 7. Post the reset as one in-place CRDT commit.
  console.log(`\nResetting ${project} to canonical (one in-place commit)...`);
  const { newHeadRef, newServerIndex } = await editProjectInPlace(jwt, {
    projectId: project,
    originalDoc: liveDoc,
    editedDoc: canonical,
    headRef: live.headRef,
    serverIndex: live.serverIndex,
  });

  console.log(`\n--- Reset complete ---`);
  console.log(`Project:     ${project}`);
  console.log(`headRef:     ${live.headRef.slice(0, 16)}… → ${newHeadRef.slice(0, 16)}…`);
  console.log(`serverIndex: ${live.serverIndex} → ${newServerIndex}`);
  console.log(`doc sha1:    ${sha1(liveDoc).slice(0, 12)} → ${sha1(canonical).slice(0, 12)}`);
  console.log(`\nThe fixture now matches test/fixtures/ui-edit/document.json.gz. Re-run the suite.`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
