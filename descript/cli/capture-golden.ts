#!/usr/bin/env tsx
/**
 * Capture match results from build-composition dry-run and save as eval fixture.
 *
 * Usage:
 *   npx tsx descript/cli/capture-golden.ts <project-id> --draft <path>
 *
 * Outputs: tests/build-composition/golden-matches.json
 */

import fs from "node:fs";
import path from "node:path";
import { getDescriptJWT, createBackup } from "../lib/descript-api.js";
import { buildComposition } from "../lib/build-composition.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { AlignmentWord } from "../lib/types.js";

async function main() {
  const args = process.argv.slice(2);
  const projectId = args.find((a) => !a.startsWith("--"));
  const draftIdx = args.indexOf("--draft");
  const draftPath = draftIdx >= 0 ? args[draftIdx + 1] : undefined;

  if (!projectId || !draftPath) {
    console.error("Usage: npx tsx descript/cli/capture-golden.ts <project-id> --draft <path>");
    process.exit(1);
  }

  // 1. Auth + backup
  console.log("Authenticating...");
  const jwt = getDescriptJWT();

  console.log("Creating backup...");
  const backup = await createBackup(jwt, projectId);
  console.log(`Project: "${backup.project.name}"`);

  // 2. Resolve project to get alignment
  const project = resolveProject(backup.doc);
  // Pick the largest sequence's alignment (most words = primary content)
  const alignment = project.sequences.length > 0
    ? project.sequences.reduce((a, b) => a.alignment.length >= b.alignment.length ? a : b).alignment
    : [];
  console.log(`Alignment: ${alignment.length} words`);

  // 3. Dry-run build-composition
  console.log("Running build-composition (dry-run)...");
  const result = await buildComposition(project, {
    draft: draftPath,
    name: "eval-golden",
    dryRun: true,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matches = (result as any).matches || [];
  console.log(`Got ${matches.length} match results`);

  // 4. Build golden fixture
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const quotes = matches.filter((m: any) => m.type === "quote");
  const golden = {
    // named for the folder the draft lives in
    fixture_id: path.basename(path.dirname(path.resolve(draftPath))),
    project_id: projectId,
    project_name: backup.project.name,
    draft_file: draftPath,
    captured_at: new Date().toISOString(),
    alignment_word_count: alignment.length,
    stats: result.stats,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    quotes: quotes.map((q: any, idx: number) => {
      if (!q.match) {
        return {
          quote_id: `q_${String(idx).padStart(3, "0")}`,
          draft_text: q.text,
          is_placeholder: true,
          script_clip: q.scriptClip || false,
          ground_truth: null,
          needs_review: q.scriptClip ? "verify_absent" : "check_miss",
        };
      }

      // Find word indices in alignment
      const startIdx = alignment.findIndex((w: AlignmentWord) => w.startTime >= q.match.startTime - 0.01);
      let endIdx = -1;
      for (let i = alignment.length - 1; i >= 0; i--) {
        if (alignment[i].endTime <= q.match.endTime + 0.01) {
          endIdx = i;
          break;
        }
      }

      // Extract transcript text
      const words = alignment.slice(
        Math.max(0, startIdx),
        Math.min(alignment.length, endIdx + 1),
      );
      const transcriptText = words.map((w: AlignmentWord) => w.word).join(" ");

      return {
        quote_id: `q_${String(idx).padStart(3, "0")}`,
        draft_text: q.text,
        is_placeholder: false,
        script_clip: false,
        ground_truth: {
          start_word_index: startIdx,
          end_word_index: endIdx,
          start_time_sec: Math.round(q.match.startTime * 100) / 100,
          end_time_sec: Math.round(q.match.endTime * 100) / 100,
          confidence: Math.round(q.match.confidence * 1000) / 1000,
          refined: q.match.refined,
          refined_by: q.match.refinedBy,
          transcript_text: transcriptText,
        },
        needs_review: q.match.confidence < 0.6 ? "low_confidence"
          : q.match.confidence < 0.7 ? "medium_confidence"
          : "ok",
      };
    }),
  };

  // 5. Save — derive filename from project name
  const slug = (backup.project.name || "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
  const rootDir = path.resolve(__dirname, "../..");
  const outDir = path.join(rootDir, "tests/build-composition");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `golden-${slug}.json`);
  fs.writeFileSync(outPath, JSON.stringify(golden, null, 2) + "\n");
  console.log(`\nSaved to: ${outPath}`);

  // 5b. Save alignment words as companion file (enables offline re-run of matching)
  // For multi-speaker: save per-track alignments too, keyed by speakerId
  const alignmentData: {
    combined: { word: string; startTime: number; endTime: number; speakerId: string | undefined }[];
    speakerMapping: Record<string, { speakerId: string | undefined; mediaRefId: string }>;
  } = {
    combined: alignment.map((w: AlignmentWord) => ({
      word: w.word,
      startTime: w.startTime,
      endTime: w.endTime,
      speakerId: w.speaker?.speakerId,
    })),
    speakerMapping: Object.fromEntries(
      Object.entries(result.stats.speakerMapping || {}).map(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ([speaker, info]: [string, any]) => [speaker, {
          speakerId: info.speakerId,
          mediaRefId: info.mediaRefId,
        }],
      ),
    ),
  };
  const alignPath = path.join(outDir, `alignment-${slug}.json`);
  fs.writeFileSync(alignPath, JSON.stringify(alignmentData) + "\n");
  const alignSize = (fs.statSync(alignPath).size / 1024).toFixed(0);
  console.log(`Saved alignment: ${alignPath} (${alignSize}KB, ${alignment.length} words)`);

  // 6. Summary
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ok = golden.quotes.filter((q: any) => q.needs_review === "ok").length;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const review = golden.quotes.filter((q: any) => q.needs_review !== "ok" && !q.is_placeholder).length;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const placeholder = golden.quotes.filter((q: any) => q.is_placeholder).length;
  console.log(`\nQuotes: ${golden.quotes.length} total`);
  console.log(`  ${ok} OK (high confidence)`);
  console.log(`  ${review} need review`);
  console.log(`  ${placeholder} placeholders (script clips / misses)`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
