#!/usr/bin/env tsx
/**
 * Roundtrip ALL Descript projects. Streams results, handles JWT refresh.
 *
 * Each project is exported, imported as a temporary copy, re-exported, diffed, and the copy deleted.
 *
 * Usage: npx tsx cli/roundtrip-all.ts [--skip-file <ids.txt>]
 *   --skip-file   project ids to leave out, one per line (e.g. those an earlier run passed)
 */

import fs from "node:fs";
import {
  getDescriptJWT,
  api,
  getDriveId,
  jwtTimeRemaining,
  createBackup,
  importProject,
} from "../lib/descript-api.js";
import { diffDocuments } from "../lib/doc-diff.js";
import type { ProjectInfo } from "../lib/types.js";

async function main() {
  const skipAt = process.argv.indexOf("--skip-file");
  const skipFile = skipAt >= 0 ? process.argv[skipAt + 1] : undefined;
  if (skipAt >= 0 && !skipFile) throw new Error("--skip-file needs a path (a file of project ids, one per line)");

  let jwt = getDescriptJWT();
  console.log(`JWT TTL: ${jwtTimeRemaining(jwt)}s`);

  const allProjects = await api<ProjectInfo[]>(
    "GET",
    `/drives/${await getDriveId(jwt)}/projects`,
    null,
    jwt
  );

  // Sort oldest first
  allProjects.sort(
    (a, b) =>
      new Date(a.created_at || 0).getTime() -
      new Date(b.created_at || 0).getTime()
  );

  // Project ids to leave out (e.g. the ones an earlier run already passed), one per line.
  const alreadyTested = new Set(
    skipFile
      ? fs.readFileSync(skipFile, "utf-8").split(/\s+/).filter((l) => l && !l.startsWith("#"))
      : [],
  );

  const todo = skipFile
    ? allProjects.filter((p) => !alreadyTested.has(p.id))
    : allProjects;

  console.log(
    `Total: ${allProjects.length} projects, testing: ${todo.length}${skipFile ? ` (skipping ${alreadyTested.size} listed in ${skipFile})` : ""}`
  );

  let passed = 0,
    failed = 0,
    errored = 0;
  const failures: string[] = [];

  for (let i = 0; i < todo.length; i++) {
    const p = todo[i];
    const name = (p.name || "Untitled").substring(0, 45);
    const created = (p.created_at || "").substring(0, 10);

    // Re-auth if needed
    if (jwtTimeRemaining(jwt) < 60) {
      console.log("\n   Re-authenticating...");
      jwt = getDescriptJWT();
      console.log(`   JWT TTL: ${jwtTimeRemaining(jwt)}s`);
    }

    process.stdout.write(
      `[${String(i + 1).padStart(3)}/${todo.length}] ${created} ${name.padEnd(45)} `
    );

    try {
      // Export
      const { doc: doc1, project } = await createBackup(jwt, p.id);

      // Import
      const { projectId: newId } = await importProject(jwt, {
        name: `${project.name} (rt)`,
        doc: doc1,
        sourceProjectId: p.id,
      });

      try {
        // Re-export
        const { doc: doc2 } = await createBackup(jwt, newId);
        const diff = diffDocuments(doc1, doc2);
        const structural = diff.differences.filter(
          (d) => d.severity === "structural"
        );

        if (diff.pass) {
          passed++;
          console.log("PASS");
        } else {
          failed++;
          const msg = `FAIL ${name}: ${structural.length} structural diffs`;
          console.log(msg);
          failures.push(msg);
          for (const d of structural.slice(0, 5)) {
            console.log(
              `  ${d.path}: ${JSON.stringify(d.expected)} → ${JSON.stringify(d.actual)}`
            );
          }
        }
      } finally {
        try {
          await api("DELETE", `/projects/${newId}`, null, jwt);
        } catch {
          /* cleanup best-effort */
        }
      }
    } catch (e) {
      errored++;
      const msg = `ERROR ${name}: ${(e as Error).message?.substring(0, 120)}`;
      console.log(msg);
      failures.push(msg);
    }
  }

  console.log(`\n${"═".repeat(60)}`);
  console.log(
    `RESULTS: ${passed} passed, ${failed} failed, ${errored} errors (of ${todo.length})`
  );
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(failed + errored > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
