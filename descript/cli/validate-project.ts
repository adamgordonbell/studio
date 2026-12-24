#!/usr/bin/env tsx
/**
 * Validate a Descript project by replaying CRDT commits locally.
 *
 * Can validate:
 *   1. A .debackup file (replays commits from commits.json)
 *   2. A live project on the server (fetches commits via API)
 *
 * Usage:
 *   descript validate <path.debackup>        # validate backup file
 *   descript validate <project-id>            # validate live project
 *   descript validate <project-id> --diff     # also diff against server document
 */

import fs from "node:fs";
import path from "node:path";
import { diff as fstDiff } from "../lib/transport/fst-differ.js";
import JSZip from "jszip";
import { replayCommits, applyDelta, validateDocumentStructure, validateDocumentDeep } from "../lib/validate-project-lib.js";
import { getDescriptJWT, api, assertSparseGraph } from "../lib/descript-api.js";
import { lintForSave } from "../lib/save-gate.js";
import { saveGateRules, saveGateNoNewRules } from "../lib/lint/index.js";
import type { Commit, DescriptDocument, SparseGraph, SparseGraphCommit } from "../lib/types.js";
import { commandFlags } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { EXIT, runMain } from "./exit.js";
import { episodeForProject } from "./first-arg.js";

// --- Main ---

/** Every check of a document, printed: its structure, then what the save gate asks, the app's own
 *  check included (lib/app-validate.ts). True when there is no error. */
function reportDocument(doc: unknown): boolean {
  const structure = validateDocumentStructure(doc);
  printResults("Document structure", structure);

  console.log(`\nRunning deep validation (Descript crash checks)...`);
  const deep = validateDocumentDeep(doc);
  printResults("Deep validation", deep);

  console.log(`\nRunning save-gate lint (${[...saveGateRules, ...saveGateNoNewRules].map((r) => r.name).join(", ")}) and the app's own check...`);
  const lint = lintForSave(doc as DescriptDocument);
  printResults("Save-gate lint", { errors: lint, warnings: [], info: [] });
  return structure.errors.length + deep.errors.length + lint.length === 0;
}

async function main(): Promise<void> {
  const { positional: [input], options } = commandFlags("validate", { booleans: ["diff"] });
  const showDiff = "diff" in options;

  if (!input) {
    console.error("Usage:");
    console.error("  descript validate <path.debackup>");
    console.error("  descript validate <project-id> [--diff]");
    process.exit(EXIT.error);
  }

  const file = inputPath(input);
  const isFile = file.endsWith(".debackup") && fs.existsSync(file);
  const isProjectId = /^[0-9a-f-]{36}$/.test(input);
  const urlMatch = input.match(/([0-9a-f-]{36})/);
  const projectId = isProjectId ? input : urlMatch?.[1];

  let commits: Commit[];
  let sourceDoc: unknown;
  let source: string;

  if (isFile) {
    source = `backup: ${path.basename(file)}`;
    console.log(`\nValidating backup: ${file}\n`);

    const buf = fs.readFileSync(file);
    const zip = await JSZip.loadAsync(buf);

    const commitsFile = zip.file("commits.json");
    if (!commitsFile) {
      console.log("No commits.json in backup — nothing to replay.");
      const docFile = zip.file("document.json");
      if (docFile) {
        sourceDoc = JSON.parse(await docFile.async("string"));
        process.exit(reportDocument(sourceDoc) ? EXIT.done : EXIT.refused);
      }
      process.exit(EXIT.done);
    }

    commits = JSON.parse(await commitsFile.async("string")) as Commit[];
    commits.sort((a, b) => (a.syncId ?? Infinity) - (b.syncId ?? Infinity));
    const docFile = zip.file("document.json");
    if (docFile) {
      sourceDoc = JSON.parse(await docFile.async("string"));
    }

    console.log(`Commits in backup: ${commits.length}`);
  } else if (projectId) {
    source = `project: ${projectId}`;
    console.log(`\nValidating live project: ${projectId}\n`);

    const jwt = getDescriptJWT();

    // Use sparse_graph (snapshot + linear commits) for complete document
    const graph = await api<SparseGraph>(
      "GET",
      `/projects/${projectId}/collab/sparse_graph`,
      null,
      jwt
    );
    assertSparseGraph(graph, `GET /projects/${projectId}/collab/sparse_graph`);

    if (graph.snapshot) {
      console.log(`Fetching snapshot ${graph.snapshot.id}...`);
      sourceDoc = await api<unknown>(
        "GET",
        `/snapshots/${graph.snapshot.id}?project=${projectId}`,
        null,
        jwt
      );
    }

    commits = (graph.commits || []) as Commit[];
    if (commits.length > 0) {
      console.log(`${commits.length} commits on top of snapshot`);
    } else if (!sourceDoc) {
      console.log("ERROR: No snapshot or commits — project has no CRDT state and won't open.");
      process.exit(EXIT.refused);
    }
  } else {
    console.error(episodeForProject(input) ?? `Not a valid .debackup file or project ID: ${input}`);
    process.exit(EXIT.error);
  }

  // --- Replay commits ---
  let replay: { doc: unknown; errors: string[]; warnings: string[]; appliedCount: number };
  if (sourceDoc && commits.length === 0) {
    // Snapshot-only (sparse_graph with no additional commits)
    console.log(`\nUsing snapshot directly (no commits to replay)`);
    replay = { doc: sourceDoc, errors: [], warnings: [], appliedCount: 0 };
  } else if (sourceDoc && commits.length > 0 && !isFile) {
    // Snapshot + linear commits on top (sparse_graph)
    console.log(`\nApplying ${commits.length} linear commits on top of snapshot...`);
    let doc: unknown = sourceDoc;
    const errors: string[] = [];
    let applied = 0;
    for (const commit of commits) {
      try {
        const c = commit as unknown as SparseGraphCommit;
        const delta = c.delta || c.graph?.delta;
        doc = applyDelta(doc, delta);
        applied++;
      } catch (err) {
        errors.push(`Commit ${applied}: ${(err as Error).message}`);
        break;
      }
    }
    replay = { doc, errors, warnings: [], appliedCount: applied };
  } else {
    // .debackup file or fallback: full commit replay
    console.log(`\nReplaying ${commits.length} commits...`);
    const startTime = Date.now();
    replay = replayCommits(commits);
    const elapsed = Date.now() - startTime;
    console.log(`Replayed ${replay.appliedCount}/${commits.length} commits in ${elapsed}ms`);
  }

  if (replay.errors.length > 0) {
    console.log(`\nCHAIN ERRORS (${replay.errors.length}):`);
    replay.errors.forEach((e) => console.log(`  ERROR: ${e}`));
  }
  if (replay.warnings.length > 0) {
    replay.warnings.forEach((w) => console.log(`  WARN: ${w}`));
  }

  // --- Validate reconstructed document ---
  let docOk = false;
  if (replay.doc) {
    console.log(`\nValidating reconstructed document...`);
    docOk = reportDocument(replay.doc);

    if (sourceDoc && showDiff) {
      console.log("\nComparing reconstructed vs backup document.json...");
      const delta = fstDiff(sourceDoc, replay.doc);
      if (!delta) {
        console.log("  MATCH: reconstructed document matches document.json exactly");
      } else {
        const deltaStr = JSON.stringify(delta);
        console.log(`  DIFF: ${deltaStr.length} chars of differences`);
        for (const key of Object.keys(delta)) {
          if (key === "_t") continue;
          console.log(`    changed: ${key}`);
        }
      }
    }
  } else {
    console.log("\nERROR: Replay produced no document — project will not open.");
  }

  // --- Summary ---
  const chainOk = replay.errors.length === 0;

  console.log(`\n${"=".repeat(50)}`);
  console.log(`Source: ${source}`);
  console.log(`Chain:    ${chainOk ? "OK" : "BROKEN"} (${replay.appliedCount}/${commits.length} commits)`);
  console.log(`Document: ${docOk ? "OK" : "INVALID"}`);
  console.log(
    `Verdict:  ${chainOk && docOk ? "HEALTHY — should open in Descript" : "BROKEN — will likely fail to open"}`
  );
  console.log(`${"=".repeat(50)}`);

  process.exit(chainOk && docOk ? EXIT.done : EXIT.refused);
}

function printResults(label: string, { errors, warnings, info }: { errors: string[]; warnings: string[]; info: string[] }): void {
  if (info.length > 0) {
    info.forEach((i) => console.log(`  ${i}`));
  }
  if (warnings.length > 0) {
    warnings.forEach((w) => console.log(`  WARN: ${w}`));
  }
  if (errors.length > 0) {
    errors.forEach((e) => console.log(`  ERROR: ${e}`));
  }
  if (errors.length === 0) {
    console.log(`  ${label}: OK`);
  }
}

runMain(main);
