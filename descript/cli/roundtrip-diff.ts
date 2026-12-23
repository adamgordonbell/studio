#!/usr/bin/env tsx
/**
 * Round-trip test: reconstruct a draft from golden fixture matches
 * and diff it against the original draft.
 *
 * Shows what a video editor would see after: draft → composition → export to draft.
 *
 * Usage:
 *   npx tsx descript/cli/roundtrip-diff.ts <golden.json> <draft.md>
 */

import fs from "node:fs";
import { formatTime } from "../lib/utils.js";
import { buildSegments } from "../lib/build/draft-model.js";
import type { GoldenQuote } from "../lib/types.js";
import { must } from "../lib/maps.js";
import { EXIT } from "./exit.js";

function main() {
  const [fixturePath, draftPath] = process.argv.slice(2);
  if (!fixturePath || !draftPath) {
    console.error("Usage: npx tsx descript/cli/roundtrip-diff.ts <fixture.json> <draft.md>");
    process.exit(EXIT.error);
  }

  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf-8"));
  const draftMd = fs.readFileSync(draftPath, "utf-8");
  const segments = buildSegments(draftMd);

  const quotes: GoldenQuote[] = fixture.quotes;

  // Map original segments to golden quotes (by draft text prefix match)
  let qi = 0;
  const results: { type: string; original: string; roundtrip: string; status: string; time?: string }[] = [];

  for (const seg of segments) {
    if (seg.type === "heading") {
      results.push({ type: "heading", original: `# ${seg.text}`, roundtrip: `# ${seg.text}`, status: "same" });
      continue;
    }
    if (seg.type === "speech" && !seg.speaker) {
      results.push({ type: "narration", original: seg.text, roundtrip: seg.text, status: "passthrough" });
      continue;
    }
    if (seg.type === "speech" && seg.speaker && qi < quotes.length) {
      const q = quotes[qi++];
      const speaker = seg.speaker || "Unknown";

      if (q.is_placeholder) {
        if (q.script_clip) {
          results.push({
            type: "script-clip",
            original: `> ${speaker}: ${seg.text}`,
            roundtrip: `[SCRIPT CLIP - text only, no audio]`,
            status: "script-clip",
          });
        } else {
          results.push({
            type: "miss",
            original: `> ${speaker}: ${seg.text}`,
            roundtrip: `[MISSING - not found in recording]`,
            status: "miss",
          });
        }
      } else {
        const gt = must(q.ground_truth, `ground truth for ${q.quote_id}`);
        const time = `${formatTime(gt.start_time_sec)}-${formatTime(gt.end_time_sec)}`;
        results.push({
          type: "matched",
          original: `> ${speaker}: ${seg.text}`,
          roundtrip: `> ${speaker}: ${gt.transcript_text}`,
          status: gt.confidence >= 0.55 ? "good" : "weak",
          time,
        });
      }
    }
  }

  // Print side-by-side
  let goodCount = 0, weakCount = 0, scriptCount = 0, missCount = 0;

  for (const r of results) {
    if (r.type === "heading") {
      console.log(`\n${"═".repeat(80)}`);
      console.log(r.original);
      console.log(`${"═".repeat(80)}`);
      continue;
    }
    if (r.type === "narration") {
      console.log(`\n  [narration passes through as-is]`);
      continue;
    }

    const icon = r.status === "good" ? "✓" : r.status === "weak" ? "?" : r.status === "script-clip" ? "✎" : "✗";
    const timeTag = r.time ? ` [${r.time}]` : "";

    console.log(`\n  ${icon}${timeTag}`);

    // Show original (truncated)
    const origLines = wrapText(r.original, 78);
    console.log(`  DRAFT:    ${origLines[0]}`);
    for (let i = 1; i < origLines.length; i++) console.log(`            ${origLines[i]}`);

    // Show roundtrip
    const rtLines = wrapText(r.roundtrip, 78);
    console.log(`  RECORDED: ${rtLines[0]}`);
    for (let i = 1; i < rtLines.length; i++) console.log(`            ${rtLines[i]}`);

    if (r.status === "good") goodCount++;
    else if (r.status === "weak") weakCount++;
    else if (r.status === "script-clip") scriptCount++;
    else missCount++;
  }

  console.log(`\n${"─".repeat(80)}`);
  console.log(`SUMMARY: ${goodCount} matched, ${weakCount} weak, ${scriptCount} script clips, ${missCount} missed`);
  console.log(`Total quotes: ${quotes.length}`);
}

function wrapText(text: string, width: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    if (line.length + w.length + 1 > width && line.length > 0) {
      lines.push(line);
      line = w;
    } else {
      line = line ? `${line} ${w}` : w;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [""];
}

main();
