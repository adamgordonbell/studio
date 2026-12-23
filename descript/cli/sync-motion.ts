#!/usr/bin/env tsx
/**
 * sync-motion.ts — Re-sync a Motion Script project from its Descript source.
 *
 * Reads project.yaml, fetches the live Descript composition, extracts new keeps,
 * updates .edits.msm files, re-derives the composition transcript, and reports
 * drift against script.md.
 *
 * Usage:
 *   just descript sync-motion <example-path>
 *   npx tsx descript/cli/sync-motion.ts <project-dir>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDescriptJWT, fetchDocument, jwtTimeRemaining } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { keptSeconds } from "../lib/extract-edits.js";
import { compositionCuts, cutFile, findCompositionByIdOrName, notCarried, recordedTrack, type SourceCut } from "../lib/composition-source.js";
import { commandFlags } from "./flags.js";

interface TrackConfig {
  name: string;
  file: string;
  assetGuid: string;
}

interface ProjectConfig {
  descript: {
    projectId: string;
    projectName: string;
    compositionName: string;
    tracks: TrackConfig[];
  };
}

function parseProjectYaml(content: string): ProjectConfig {
  // Simple yaml parser — no dependency needed for this flat structure
  const config: ProjectConfig = {
    descript: { projectId: "", projectName: "", compositionName: "", tracks: [] },
  };

  let currentTrack: Partial<TrackConfig> | null = null;

  // only the descript: block: another top-level block (take:, src/take.ts) has its own file: keys
  let inDescript = true;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^\S/.test(line)) inDescript = trimmed.startsWith("descript:");
    if (!inDescript) continue;

    const kv = trimmed.match(/^(\w+):\s*"?([^"]*)"?\s*$/);
    if (!kv) {
      if (trimmed === "- name:") continue; // empty value handled below
      if (trimmed.startsWith("- name:")) {
        // New track entry
        if (currentTrack?.name) {
          config.descript.tracks.push(currentTrack as TrackConfig);
        }
        currentTrack = { name: trimmed.replace("- name:", "").trim() };
        continue;
      }
      continue;
    }

    const [, key, val] = kv;
    if (currentTrack) {
      if (key === "file") currentTrack.file = val;
      else if (key === "assetGuid") currentTrack.assetGuid = val;
      else if (key === "name") {
        // might be a top-level key after tracks section
        if (line.startsWith("      ")) {
          // indented = track property
        } else {
          // push last track
          if (currentTrack.name) config.descript.tracks.push(currentTrack as TrackConfig);
          currentTrack = null;
        }
      }
    }

    if (!currentTrack) {
      if (key === "projectId") config.descript.projectId = val;
      else if (key === "projectName") config.descript.projectName = val;
      else if (key === "compositionName") config.descript.compositionName = val;
    }
  }

  // Push last track
  if (currentTrack?.name) {
    config.descript.tracks.push(currentTrack as TrackConfig);
  }

  return config;
}

function diffKeeps(
  oldContent: string,
  newContent: string,
): { changed: boolean; oldCount: number; newCount: number; summary: string } {
  const parseKeeps = (s: string) =>
    s
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

  const oldKeeps = parseKeeps(oldContent);
  const newKeeps = parseKeeps(newContent);

  if (oldKeeps.join("\n") === newKeeps.join("\n")) {
    return { changed: false, oldCount: oldKeeps.length, newCount: newKeeps.length, summary: "no changes" };
  }

  // Count differences
  const added = newKeeps.filter((k) => !oldKeeps.includes(k)).length;
  const removed = oldKeeps.filter((k) => !newKeeps.includes(k)).length;
  const parts: string[] = [];
  if (added > 0) parts.push(`+${added} added`);
  if (removed > 0) parts.push(`-${removed} removed`);
  if (oldKeeps.length !== newKeeps.length) parts.push(`${oldKeeps.length} → ${newKeeps.length} keeps`);

  return {
    changed: true,
    oldCount: oldKeeps.length,
    newCount: newKeeps.length,
    summary: parts.join(", ") || "reordered",
  };
}

async function main(): Promise<void> {
  const { positional: [projectDir], options } = commandFlags({ booleans: ["regenerate"] });
  const regenerate = "regenerate" in options;

  if (!projectDir) {
    console.error("Usage: just descript sync-motion <project-dir> [--regenerate]");
    console.error("  e.g.: just descript sync-motion examples/experiment-loop/long2-descript");
    console.error("  --regenerate  Re-draft script.md from updated transcript");
    process.exit(1);
  }

  // Resolve to studio root
  const studioRoot = path.resolve(fileURLToPath(import.meta.url), "../../../");
  const absProjectDir = path.resolve(studioRoot, projectDir);

  // 1. Read project.yaml
  const yamlPath = path.join(absProjectDir, "project.yaml");
  if (!fs.existsSync(yamlPath)) {
    console.error(`No project.yaml found at ${yamlPath}`);
    process.exit(1);
  }

  const config = parseProjectYaml(fs.readFileSync(yamlPath, "utf-8"));
  const { projectId, compositionName, tracks } = config.descript;
  console.log(`Project: ${config.descript.projectName}`);
  console.log(`Composition: ${compositionName}`);
  console.log(`Tracks: ${tracks.map((t) => t.name).join(", ")}`);

  // 2. Fetch live Descript project
  console.log("\nFetching Descript project...");
  const jwt = getDescriptJWT();
  console.log(`JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);
  const { doc } = await fetchDocument(jwt, projectId, { readOnly: true });

  // 3. Resolve and extract keeps
  const resolved = resolveProject(doc);
  const composition = findCompositionByIdOrName(resolved.compositions, { name: compositionName });
  const plays = compositionCuts(composition, resolved.sequences);
  for (const cut of plays.cuts) console.log(`Extracted ${cut.keeps.length} keeps of "${cut.label}" (${keptSeconds(cut.keeps).toFixed(1)}s)`);

  // 4. Compare and update edits files
  const syncedAt = new Date().toISOString();
  let anyChanged = false;

  const written = new Set<SourceCut>();
  for (const track of tracks) {
    const cut = recordedTrack(plays.cuts, track)?.cut;
    if (!cut) {
      console.warn(`  ⚠ ${track.name}: "${compositionName}" no longer plays it; keeping its cut on disk`);
      continue;
    }
    written.add(cut);
    // Find the edits file for this track
    const editsFileName = `${track.name}.edits.msm`;
    const editsPath = path.join(absProjectDir, editsFileName);

    const newContent = cutFile(cut, plays, { compositionName, syncedAt }, editsFileName);

    if (fs.existsSync(editsPath)) {
      const oldContent = fs.readFileSync(editsPath, "utf-8");
      const diff = diffKeeps(oldContent, newContent);

      if (diff.changed) {
        fs.writeFileSync(editsPath, newContent);
        console.log(`  ✎ ${editsFileName}: ${diff.summary}`);
        anyChanged = true;
      } else {
        console.log(`  ✓ ${editsFileName}: unchanged`);
      }
    } else {
      fs.writeFileSync(editsPath, newContent);
      console.log(`  + ${editsFileName}: created (${cut.keeps.length} keeps)`);
      anyChanged = true;
    }
  }

  for (const line of notCarried(plays, written)) console.warn(`  ⚠ ${line}`);

  // 5. Re-derive composition transcript if edits changed
  const outDir = path.join(absProjectDir, "out");
  const sourceTranscriptPath = path.join(outDir, "source-transcript.json");
  const transcriptPath = path.join(outDir, "transcript.json");

  if (anyChanged && fs.existsSync(sourceTranscriptPath)) {
    console.log("\nRe-deriving composition transcript...");
    const { deriveCompositionTranscript } = await import("../../src/compiler/init.js");
    deriveCompositionTranscript(absProjectDir);
    console.log("  Transcript updated");
  } else if (!anyChanged) {
    console.log("\nNo edits changed — transcript is current.");
  } else {
    console.log("\nWarning: no source-transcript.json — run init first to generate transcript.");
  }

  // 6. Check script drift
  const scriptPath = path.join(absProjectDir, "script.md");
  if (fs.existsSync(scriptPath) && fs.existsSync(transcriptPath)) {
    console.log("\nChecking script drift...");
    const { extractSpokenWords, syncResult } = await import("../../src/compiler/sync.js");
    const { loadCompositionTranscript } = await import("../../src/compiler/sync.js");

    const script = fs.readFileSync(scriptPath, "utf-8");
    const captions = loadCompositionTranscript(absProjectDir);
    const scriptWords = extractSpokenWords(script);
    const { ops, inserts, deletes, corrections, badWindow } = syncResult(scriptWords, captions);

    const totalOps = inserts + deletes + corrections;
    if (totalOps === 0) {
      console.log("  ✓ Script is in sync with transcript");
    } else {
      console.log(`  Drift: ${corrections} corrected, ${inserts} inserted, ${deletes} deleted`);

      // Show which script words were cut (insert ops = in script, not in transcript)
      if (inserts > 0) {
        const insertOps = ops.filter((o: { type: string }) => o.type === "insert");
        // Group consecutive inserts into runs
        const runs: { start: number; words: string[] }[] = [];
        for (const op of insertOps) {
          const idx = (op as { scriptIdx: number }).scriptIdx;
          const word = scriptWords[idx];
          const lastRun = runs[runs.length - 1];
          if (lastRun && idx === lastRun.start + lastRun.words.length) {
            lastRun.words.push(word);
          } else {
            runs.push({ start: idx, words: [word] });
          }
        }
        console.log(
          `\n  Script words no longer in transcript (${runs.length} section${runs.length > 1 ? "s" : ""} cut):`,
        );
        for (const run of runs.slice(0, 10)) {
          const preview = run.words.slice(0, 12).join(" ");
          const ellipsis = run.words.length > 12 ? "..." : "";
          console.log(`    ✂ "${preview}${ellipsis}" (${run.words.length} words)`);
        }
        if (runs.length > 10) console.log(`    ... and ${runs.length - 10} more sections`);
      }

      if (badWindow) {
        console.log(`\n  ⚠ Large drift — re-run with --regenerate to re-draft script.md`);
      }
    }

    // Regenerate script if requested
    if (regenerate && totalOps > 0) {
      console.log("\nRegenerating script.md...");
      const { draftScript } = await import("../../src/compiler/init.js");
      // Read VIDEO declarations from current script to preserve them
      const videoLines = script.split("\n").filter((l: string) => l.startsWith("VIDEO "));
      await draftScript(absProjectDir, tracks[0]?.file || "main.mp4", videoLines);
      console.log("  Script regenerated");
    } else if (regenerate && totalOps === 0) {
      console.log("\nScript already in sync — nothing to regenerate.");
    }
  } else if (!fs.existsSync(scriptPath)) {
    console.log("\nNo script.md — run init first.");
  }

  // Summary
  console.log(anyChanged ? "\n--- Sync complete (edits updated) ---" : "\n--- Sync complete (no changes) ---");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
