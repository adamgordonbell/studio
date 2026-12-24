#!/usr/bin/env tsx
/**
 * roundtrip-test.ts — Export → import → re-export → diff.
 *
 * Verifies that documents survive Descript's import pipeline unchanged.
 * Any structural differences reveal fields Descript rejected or rewrote.
 *
 * Usage:
 *   npx tsx descript/cli/roundtrip-test.ts [project-id-or-url]   # single project
 *   npx tsx descript/cli/roundtrip-test.ts --all                 # all recent projects
 *   npx tsx descript/cli/roundtrip-test.ts --fixtures             # .debackup files only
 */

import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import {
  getDescriptJWT,
  createBackup,
  importProject,
  listProjects,
  parseProjectId,
  jwtTimeRemaining,
  api,
} from "../lib/descript-api.js";
import { diffDocuments, type DiffResult } from "../lib/doc-diff.js";
import type { DescriptDocument } from "../lib/types.js";
import { commandFlags } from "./flags.js";
import { EXIT, runMain } from "./exit.js";

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const DESCRIPT_DIR = path.resolve(__dirname, "..");

// ─── Helpers ────────────────────────────────────────────────────────────────

function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function formatAge(dateStr: string): string {
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

async function pickProject(jwt: string): Promise<string> {
  console.log("\nFetching recent projects...\n");
  const projects = await listProjects(jwt, { limit: 10 });

  if (projects.length === 0) {
    console.error("No projects found.");
    process.exit(EXIT.error);
  }

  const maxNameLen = Math.min(50, Math.max(...projects.map((p) => (p.name || "Untitled").length)));

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const num = String(i + 1).padStart(2);
    const name = (p.name || "Untitled").substring(0, 50).padEnd(maxNameLen);
    const age = formatAge(p.updated_at || p.created_at || new Date().toISOString());
    console.log(`  ${num}. ${name}  ${age}`);
  }

  console.log("");
  const answer = await prompt("Pick a project (number): ");
  const idx = Number(answer) - 1;

  if (!Number.isInteger(idx) || idx < 0 || idx >= projects.length) {
    console.error("Invalid selection.");
    process.exit(EXIT.error);
  }

  const picked = projects[idx];
  console.log(`\nSelected: "${picked.name}" (${picked.id})`);
  return picked.id;
}

// ─── Roundtrip core ─────────────────────────────────────────────────────────

interface RoundtripResult {
  name: string;
  diff: DiffResult;
  error?: string;
}

async function roundtripProject(projectId: string, jwt: string): Promise<RoundtripResult> {
  // Step 1: Export (backup)
  console.log("\n── Step 1: Export original ──");
  const { doc: doc1, project } = await createBackup(jwt, projectId);
  const name = project.name || "Untitled";
  console.log(`   Project: "${name}"`);

  // Step 2: Import as new project
  console.log("\n── Step 2: Import as roundtrip test ──");
  const { projectId: newId } = await importProject(jwt, {
    name: `${name} (roundtrip test)`,
    doc: doc1,
    sourceProjectId: projectId,
  });

  try {
    // Step 3: Re-export
    console.log("\n── Step 3: Re-export ──");
    const { doc: doc2 } = await createBackup(jwt, newId);

    // Step 4: Diff
    console.log("\n── Step 4: Diff ──");
    const diff = diffDocuments(doc1, doc2);
    return { name, diff };
  } finally {
    // Step 5: Cleanup
    console.log("\n── Cleanup: deleting test project ──");
    try {
      await api("DELETE", `/projects/${newId}`, null, jwt);
      console.log("   Deleted.");
    } catch (e) {
      console.error(`   Failed to delete: ${(e as Error).message}`);
    }
  }
}

async function roundtripFixture(backupPath: string, jwt: string): Promise<RoundtripResult> {
  const name = path.basename(backupPath, ".debackup");
  console.log(`\n══ Fixture: ${name} ══`);

  // Load .debackup
  const buf = fs.readFileSync(backupPath);
  const zip = await JSZip.loadAsync(buf);
  const docJson = await zip.file("document.json")?.async("string");
  if (!docJson) throw new Error(`No document.json in ${backupPath}`);
  const doc1 = JSON.parse(docJson) as DescriptDocument;

  // We need a source project ID for media asset copying.
  // Use the projectId embedded in the doc.
  const sourceProjectId = doc1.projectId;

  // Import
  console.log("   Importing fixture...");
  const { projectId: newId } = await importProject(jwt, {
    name: `${name} (roundtrip test)`,
    doc: doc1,
    sourceProjectId,
  });

  try {
    // Re-export
    console.log("   Re-exporting...");
    const { doc: doc2 } = await createBackup(jwt, newId);

    // Diff
    const diff = diffDocuments(doc1, doc2);
    return { name, diff };
  } finally {
    // Cleanup
    console.log("   Cleaning up...");
    try {
      await api("DELETE", `/projects/${newId}`, null, jwt);
      console.log("   Deleted.");
    } catch (e) {
      console.error(`   Failed to delete: ${(e as Error).message}`);
    }
  }
}

// ─── Report ─────────────────────────────────────────────────────────────────

function printResult(result: RoundtripResult): void {
  const { name, diff, error } = result;

  if (error) {
    console.log(`\n❌ ${name}: ERROR — ${error}`);
    return;
  }

  const structural = diff.differences.filter((d) => d.severity === "structural");
  const cosmetic = diff.differences.filter((d) => d.severity === "cosmetic");

  if (diff.pass) {
    console.log(`\n✅ ${name}: PASS (${cosmetic.length} cosmetic diff${cosmetic.length !== 1 ? "s" : ""})`);
  } else {
    console.log(`\n❌ ${name}: FAIL (${structural.length} structural, ${cosmetic.length} cosmetic)`);
  }

  if (structural.length > 0) {
    console.log("\n   Structural differences:");
    for (const d of structural) {
      console.log(`     ${d.path}`);
      console.log(`       before: ${JSON.stringify(d.expected)}`);
      console.log(`       after:  ${JSON.stringify(d.actual)}`);
    }
  }

  if (cosmetic.length > 0) {
    console.log("\n   Cosmetic differences:");
    for (const d of cosmetic) {
      console.log(`     ${d.path}: ${JSON.stringify(d.expected)} → ${JSON.stringify(d.actual)}`);
    }
  }
}

function printSummary(results: RoundtripResult[]): void {
  console.log(`\n${"═".repeat(60)}`);
  console.log("ROUNDTRIP TEST SUMMARY");
  console.log(`${"═".repeat(60)}`);

  const passed = results.filter((r) => !r.error && r.diff.pass);
  const failed = results.filter((r) => !r.error && !r.diff.pass);
  const errored = results.filter((r) => r.error);

  for (const r of results) {
    const icon = r.error ? "💥" : r.diff.pass ? "✅" : "❌";
    const detail = r.error
      ? `ERROR — ${r.error.substring(0, 80)}`
      : r.diff.pass
        ? "PASS"
        : `FAIL (${r.diff.differences.filter((d) => d.severity === "structural").length} structural)`;
    console.log(`  ${icon} ${r.name}: ${detail}`);
  }

  console.log(`\n  ${passed.length} passed, ${failed.length} failed, ${errored.length} errors`);
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { positional: [input], options } = commandFlags("roundtrip", { booleans: ["all", "fixtures"] });
  const allMode = "all" in options;
  const fixturesMode = "fixtures" in options;

  if (!allMode && !fixturesMode && !input) {
    // Interactive: single project with picker
    const jwt = getDescriptJWT();
    console.log(`JWT TTL: ${jwtTimeRemaining(jwt)}s`);
    const projectId = await pickProject(jwt);
    const result = await roundtripProject(projectId, jwt);
    printResult(result);
    process.exit(result.diff.pass ? EXIT.done : EXIT.refused);
  }

  if (input && !allMode && !fixturesMode) {
    // Single project by ID/URL
    const jwt = getDescriptJWT();
    console.log(`JWT TTL: ${jwtTimeRemaining(jwt)}s`);
    const projectId = parseProjectId(input);
    if (!projectId) {
      console.error(`Cannot parse project ID from: ${input}`);
      process.exit(EXIT.error);
    }
    const result = await roundtripProject(projectId, jwt);
    printResult(result);
    process.exit(result.diff.pass ? EXIT.done : EXIT.refused);
  }

  const results: RoundtripResult[] = [];

  // --fixtures: test .debackup files
  if (fixturesMode) {
    const jwt = getDescriptJWT();
    console.log(`JWT TTL: ${jwtTimeRemaining(jwt)}s`);

    const backups = fs.readdirSync(DESCRIPT_DIR)
      .filter((f) => f.endsWith(".debackup"))
      .map((f) => path.join(DESCRIPT_DIR, f));

    if (backups.length === 0) {
      console.log("No .debackup files found.");
      process.exit(EXIT.done);
    }

    console.log(`Found ${backups.length} fixture(s)\n`);

    for (const bp of backups) {
      try {
        // Re-auth if JWT is expiring
        let currentJwt = jwt;
        if (jwtTimeRemaining(currentJwt) < 60) {
          console.log("   JWT expiring, re-authenticating...");
          currentJwt = getDescriptJWT();
        }
        const result = await roundtripFixture(bp, currentJwt);
        results.push(result);
        printResult(result);
      } catch (e) {
        const result: RoundtripResult = { name: path.basename(bp, ".debackup"), diff: { pass: false, differences: [] }, error: (e as Error).message };
        results.push(result);
        printResult(result);
      }
    }
  }

  // --all: test recent live projects
  if (allMode) {
    let jwt = getDescriptJWT();
    console.log(`JWT TTL: ${jwtTimeRemaining(jwt)}s`);

    const projects = await listProjects(jwt, { limit: 10 });
    console.log(`Testing ${projects.length} project(s)\n`);

    for (const project of projects) {
      try {
        // Re-auth if JWT is expiring
        if (jwtTimeRemaining(jwt) < 60) {
          console.log("   JWT expiring, re-authenticating...");
          jwt = getDescriptJWT();
        }
        console.log(`\n══ ${project.name} ══`);
        const result = await roundtripProject(project.id, jwt);
        results.push(result);
        printResult(result);
      } catch (e) {
        const result: RoundtripResult = {
          name: project.name || project.id,
          diff: { pass: false, differences: [] },
          error: (e as Error).message,
        };
        results.push(result);
        printResult(result);
      }
    }
  }

  printSummary(results);
  const anyFail = results.some((r) => r.error || !r.diff.pass);
  process.exit(anyFail ? EXIT.refused : EXIT.done);
}

runMain(main);
