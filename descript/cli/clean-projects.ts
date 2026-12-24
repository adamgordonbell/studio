#!/usr/bin/env tsx
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDescriptJWT, listProjects, api } from "../lib/descript-api.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { pushTo } from "../lib/maps.js";
import { EXIT, runMain } from "./exit.js";

interface ProjectEntry {
  name: string;
  ageStr: string;
  id: string;
}

function formatAge(ms: number): string {
  const hours = Math.round(ms / 3600000);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

async function main() {
  // the count is a plain argument, not a flag; read under the same rule
  const [limit = "50"] = commandFlags("clean", {}).positional;
  const count = orFlagExit(() => numFlag({ limit }, "limit", { min: 1, int: true }));
  const jwt = getDescriptJWT();
  const projects = await listProjects(jwt, { limit: count });

  // Group by name
  const groups = new Map<string, ProjectEntry[]>();
  for (const p of projects) {
    const name = p.name || "Untitled";
    const age = Date.now() - new Date(p.updated_at || p.created_at || "").getTime();
    const entry: ProjectEntry = { name, ageStr: formatAge(age), id: p.id };
    pushTo(groups, name, entry);
  }

  // Build the interactive file — duplicates grouped together
  const tmpFile = path.join(os.tmpdir(), `descript-clean-${Date.now()}.txt`);
  const lines = [
    "# Descript Project Cleanup",
    "# Change 'keep' to 'delete' for projects you want to remove.",
    "# Save and close the editor when done.",
    "#",
  ];

  // Duplicates first, then singles
  const dupes = [...groups.entries()].filter(([, v]) => v.length > 1);
  const singles = [...groups.entries()].filter(([, v]) => v.length === 1);

  if (dupes.length > 0) {
    lines.push("", "# ── Duplicates ──────────────────────────────────────────────");
    for (const [name, entries] of dupes) {
      lines.push("", `# ${name} (${entries.length} copies)`);
      for (const e of entries) {
        lines.push(`keep    ${e.name.substring(0, 50).padEnd(50)}  ${e.ageStr.padEnd(5)}  ${e.id}`);
      }
    }
  }

  if (singles.length > 0) {
    lines.push("", "# ── Unique ─────────────────────────────────────────────────");
    for (const [, entries] of singles) {
      const e = entries[0];
      lines.push(`keep    ${e.name.substring(0, 50).padEnd(50)}  ${e.ageStr.padEnd(5)}  ${e.id}`);
    }
  }

  fs.writeFileSync(tmpFile, lines.join("\n") + "\n");

  // Open in editor and wait
  const editor = process.env.EDITOR || "code --wait";
  try {
    execSync(`${editor} ${tmpFile}`, { stdio: "inherit" });
  } catch {
    console.error("Editor exited with error. Aborting.");
    fs.unlinkSync(tmpFile);
    process.exit(EXIT.error);
  }

  // Parse result
  const result = fs.readFileSync(tmpFile, "utf-8");
  fs.unlinkSync(tmpFile);

  const toDelete: { id: string; name: string }[] = [];
  const keepCount = { keep: 0, delete: 0 };
  for (const line of result.split("\n")) {
    if (line.startsWith("#") || !line.trim()) continue;
    const match = line.match(
      /^(keep|delete)\s+(.+?)\s+\d+[hd]\s+([0-9a-f-]{36})$/
    );
    if (!match) continue;
    if (match[1] === "delete") {
      toDelete.push({ id: match[3], name: match[2].trim() });
      keepCount.delete++;
    } else {
      keepCount.keep++;
    }
  }

  if (toDelete.length === 0) {
    console.log("Nothing to delete.");
    process.exit(EXIT.done);
  }

  console.log(`\nKeeping ${keepCount.keep}, deleting ${keepCount.delete}:\n`);
  for (const { id, name } of toDelete) {
    console.log(`  ${name}  ${id}`);
  }
  console.log();

  // Confirm — require "yes" not just "y"
  const rl = await import("readline");
  const iface = rl.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) =>
    iface.question('Type "yes" to proceed: ', resolve)
  );
  iface.close();

  if (answer.trim() !== "yes") {
    console.log("Aborted.");
    process.exit(EXIT.done);
  }

  for (const { id, name } of toDelete) {
    try {
      await api<void>("DELETE", `/projects/${id}`, null, jwt);
      console.log(`  Deleted: ${name}`);
    } catch (e) {
      console.error(`  Failed: ${name} — ${(e as Error).message}`);
    }
  }

  console.log("\nDone.");
}

runMain(main);
