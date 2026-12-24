#!/usr/bin/env tsx
/**
 * Review golden fixture matches side-by-side.
 *
 * For each matched quote, shows:
 *   - Draft text (what we wanted to find)
 *   - Transcript text (what the system matched)
 *   - Time range and confidence
 *   - Flags for potential issues
 *
 * Usage:
 *   npx tsx descript/cli/review-golden.ts tests/fixtures/golden-116.json
 *   npx tsx descript/cli/review-golden.ts tests/fixtures/golden-116.json --issues-only
 */

import fs from "node:fs";
import { formatTime } from "../lib/utils.js";
import type { GoldenQuote } from "../lib/types.js";
import { programFlags } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { must } from "../lib/maps.js";
import { EXIT } from "./exit.js";

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

// Simple word overlap check (normalized)
function wordOverlap(a: string, b: string): number {
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter(Boolean);
  const aWords = new Set(normalize(a));
  const bWords = normalize(b);
  if (aWords.size === 0 || bWords.length === 0) return 0;
  const overlap = bWords.filter((w) => aWords.has(w)).length;
  return overlap / Math.max(aWords.size, bWords.length);
}

/** Where the quote is in the recording: every quote but a placeholder has it. */
const groundTruth = (q: GoldenQuote) => must(q.ground_truth, `ground truth for ${q.quote_id}`);

function diagnose(q: GoldenQuote): string[] {
  const issues: string[] = [];
  if (q.is_placeholder) return issues;
  const gt = groundTruth(q);
  const draftWords = wordCount(q.draft_text);
  const transcriptWords = wordCount(gt.transcript_text);
  const ratio = transcriptWords / draftWords;
  const duration = gt.end_time_sec - gt.start_time_sec;
  const overlap = wordOverlap(q.draft_text, gt.transcript_text);

  if (ratio > 2.0) issues.push(`LONG: transcript ${ratio.toFixed(1)}x draft (${transcriptWords}/${draftWords} words)`);
  if (ratio < 0.5) issues.push(`SHORT: transcript ${ratio.toFixed(1)}x draft (${transcriptWords}/${draftWords} words)`);
  if (duration < 1) issues.push(`BRIEF: ${duration.toFixed(1)}s`);
  if (duration > 120) issues.push(`VERY LONG: ${duration.toFixed(0)}s`);
  if (gt.confidence < 0.6) issues.push(`LOW CONF: ${gt.confidence.toFixed(3)}`);
  if (overlap < 0.2) issues.push(`WRONG?: only ${(overlap * 100).toFixed(0)}% word overlap — may be wrong content`);

  return issues;
}

function main() {
  const { positional: [typed], options } = programFlags({ booleans: ["issues-only"] });
  const issuesOnly = "issues-only" in options;

  const fixturePath = typed && inputPath(typed);
  if (!fixturePath) {
    console.error("Usage: npx tsx descript/cli/review-golden.ts <fixture.json> [--issues-only]");
    process.exit(EXIT.error);
  }

  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf-8"));
  const quotes: GoldenQuote[] = fixture.quotes;

  console.log(`\nReviewing: ${fixture.project_name} (${quotes.length} quotes)\n`);

  let issueCount = 0;
  let okCount = 0;
  let placeholderCount = 0;

  for (const q of quotes) {
    if (q.is_placeholder) {
      placeholderCount++;
      if (!issuesOnly) {
        console.log(`${q.quote_id} [${q.script_clip ? "SCRIPT CLIP" : "MISS"}]`);
        console.log(`  Draft: "${q.draft_text.substring(0, 80)}..."`);
        console.log();
      }
      continue;
    }

    const gt = groundTruth(q);
    const issues = diagnose(q);
    const draftWords = wordCount(q.draft_text);
    const transcriptWords = wordCount(gt.transcript_text);

    if (issuesOnly && issues.length === 0) {
      okCount++;
      continue;
    }

    const flag = issues.length > 0 ? ` ⚠ ${issues.join(", ")}` : "";
    console.log(`${q.quote_id} [${formatTime(gt.start_time_sec)}-${formatTime(gt.end_time_sec)}] conf=${gt.confidence.toFixed(3)} by=${gt.refined_by} words=${draftWords}→${transcriptWords}${flag}`);
    console.log(`  Draft:      "${q.draft_text.substring(0, 120)}${q.draft_text.length > 120 ? "..." : ""}"`);
    console.log(`  Transcript: "${gt.transcript_text.substring(0, 120)}${gt.transcript_text.length > 120 ? "..." : ""}"`);

    if (issues.length > 0) {
      issueCount++;
    } else {
      okCount++;
    }
    console.log();
  }

  console.log("─".repeat(60));
  console.log(`OK: ${okCount} | Issues: ${issueCount} | Placeholders: ${placeholderCount} | Total: ${quotes.length}`);
}

main();
