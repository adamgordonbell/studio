#!/usr/bin/env tsx
/**
 * compare-composition.ts — Compare a draft against a round-tripped composition.
 *
 * Aligns segments by section (heading) and type (quote/narration), then compares
 * word counts to find where the composition grabbed too much or too little audio.
 *
 * Usage:
 *   node compare-composition.js <draft.md> <roundtrip.md>
 *   node compare-composition.js <draft.md> --project <id> --comp <name>
 *
 * The second form fetches the project live, dumps the composition, and compares.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSegments } from "../lib/build-composition.js";
import { getDescriptJWT, createBackup, parseProjectId } from "../lib/descript-api.js";
import { dumpComposition } from "./dump.js";
import { compositionOrExit } from "./shared.js";
import type { ScriptSegment } from "../lib/script.js";

// ─── Parse round-trip markdown ──────────────────────────────────────────────

/**
 * Parse a round-tripped composition dump into segments.
 * Same logic as buildSegments but doesn't strip strikethroughs (already clean).
 */
function parseRoundtrip(markdown: string): ScriptSegment[] {
  return buildSegments(markdown);
}

// ─── Comparison ─────────────────────────────────────────────────────────────

function wc(s: string): number {
  return s.split(/\s+/).filter(Boolean).length;
}

interface Segment {
  type: string;
  text: string;
  speaker?: string;
  parts?: number;
}

interface Section {
  heading: string;
  items: Segment[];
}

interface SegmentResult {
  type: string;
  label: string;
  draftWords: number;
  rtWords: number;
  ratio: number;
  preview: string;
  speakerMismatch?: { draft: string | undefined; rt: string | undefined };
}

interface SectionResult {
  heading: string;
  segments: SegmentResult[];
  draftWords: number;
  rtWords: number;
}

interface Issue {
  severity: string;
  section?: string;
  msg: string;
}

interface ComparisonResults {
  sections: SectionResult[];
  totals: { draftWords: number; rtWords: number; issues: number };
  issues: Issue[];
}

/**
 * Split segments into sections delimited by headings.
 */
function splitSections(segments: Segment[]): Section[] {
  const sections: Section[] = [];
  let cur: Section = { heading: "(start)", items: [] };
  for (const s of segments) {
    if (s.type === "heading") {
      sections.push(cur);
      cur = { heading: s.text, items: [] };
    } else {
      cur.items.push(s);
    }
  }
  sections.push(cur);
  return sections.filter((s) => s.items.length > 0);
}

/**
 * Merge consecutive narration items into single blocks.
 * This undoes multi-segment splits so we can compare 1:1 with the draft.
 */
function mergeNarration(items: Segment[]): Segment[] {
  const groups: Segment[] = [];
  let narrBuf: string[] = [];
  for (const item of items) {
    if (item.type === "speech" && !item.speaker) {
      narrBuf.push(item.text);
    } else {
      if (narrBuf.length) {
        groups.push({ type: "speech", text: narrBuf.join(" "), parts: narrBuf.length });
        narrBuf = [];
      }
      groups.push(item);
    }
  }
  if (narrBuf.length) {
    groups.push({ type: "speech", text: narrBuf.join(" "), parts: narrBuf.length });
  }
  return groups;
}

/**
 * Compare draft segments against round-trip segments.
 * Returns { sections, totals, issues }.
 */
function compareComposition(draftMd: string, roundtripMd: string): ComparisonResults {
  const draft = buildSegments(draftMd);
  const rt = parseRoundtrip(roundtripMd);

  const dSec = splitSections(draft);
  const rSec = splitSections(rt);

  const results: ComparisonResults = {
    sections: [],
    totals: { draftWords: 0, rtWords: 0, issues: 0 },
    issues: [],
  };

  for (let si = 0; si < Math.max(dSec.length, rSec.length); si++) {
    const ds = dSec[si];
    const rs = rSec[si];

    if (!rs) {
      results.issues.push({ severity: "error", msg: `MISSING section in round-trip: "${ds.heading}"` });
      continue;
    }
    if (!ds) {
      results.issues.push({ severity: "error", msg: `EXTRA section in round-trip: "${rs.heading}"` });
      continue;
    }

    const dGroups = mergeNarration(ds.items);
    const rGroups = mergeNarration(rs.items);

    const sectionResult: SectionResult = {
      heading: ds.heading,
      segments: [],
      draftWords: 0,
      rtWords: 0,
    };

    let di = 0, ri = 0;

    while (di < dGroups.length || ri < rGroups.length) {
      const d = dGroups[di];
      const r = rGroups[ri];

      if (!d && !r) break;

      // If types match, compare directly
      if (d && r && d.type === r.type) {
        const dw = wc(d.text);
        const rw = wc(r.text);
        const ratio = rw / Math.max(dw, 1);
        const label = (d.type === "speech" && d.speaker) ? (d.speaker || "??") : "NARR";

        const seg: SegmentResult = {
          type: d.type,
          label,
          draftWords: dw,
          rtWords: rw,
          ratio,
          preview: d.text.substring(0, 60).replace(/\n/g, " "),
        };

        if (d.type === "speech" && d.speaker && d.speaker !== r.speaker) {
          seg.speakerMismatch = { draft: d.speaker, rt: r.speaker };
        }

        sectionResult.segments.push(seg);
        sectionResult.draftWords += dw;
        sectionResult.rtWords += rw;
        results.totals.draftWords += dw;
        results.totals.rtWords += rw;

        if (ratio > 1.2 || ratio < 0.8) {
          results.totals.issues++;
          const dir = ratio > 1 ? "too much" : "too little";
          results.issues.push({
            severity: "warn",
            section: ds.heading,
            msg: `${label} ${dw}w→${rw}w (${ratio.toFixed(1)}x) ${dir}: "${seg.preview}..."`,
          });
        }

        di++;
        ri++;
      } else if (d && (!r || (d.type === "speech" && !d.speaker))) {
        // Draft has narration, RT doesn't — skip
        di++;
      } else if (r && (!d || (r.type === "speech" && !r.speaker))) {
        // RT has extra narration — skip
        ri++;
      } else {
        // Type mismatch (quote vs quote with different alignment)
        di++;
        ri++;
      }
    }

    results.sections.push(sectionResult);
  }

  return results;
}

/**
 * Print comparison results to console.
 */
function printResults(results: ComparisonResults): number {
  console.log("=== Composition Quality Report ===\n");

  for (const sec of results.sections) {
    const ratio = sec.rtWords / Math.max(sec.draftWords, 1);
    const flag = ratio > 1.1 || ratio < 0.9 ? " !!!" : "";
    console.log(
      `── ${sec.heading} ── ${sec.draftWords}w → ${sec.rtWords}w (${ratio.toFixed(2)}x)${flag}`
    );

    for (const seg of sec.segments) {
      const r = seg.ratio;
      let flag = "";
      if (r > 1.2) flag = `  !!! +${Math.round((r - 1) * 100)}% too much`;
      else if (r < 0.8) flag = `  !!! -${Math.round((1 - r) * 100)}% too little`;
      else if (r > 1.1 || r < 0.9) flag = `  ~ ${r > 1 ? "+" : ""}${Math.round((r - 1) * 100)}%`;

      if (flag || seg.speakerMismatch) {
        const spk = seg.speakerMismatch
          ? ` [SPEAKER: ${seg.speakerMismatch.draft}→${seg.speakerMismatch.rt}]`
          : "";
        console.log(
          `    ${seg.label.padEnd(5)} ${String(seg.draftWords).padStart(3)}w → ${String(seg.rtWords).padStart(3)}w (${seg.ratio.toFixed(1)}x)${flag}${spk}  "${seg.preview}..."`
        );
      }
    }
  }

  const t = results.totals;
  const totalRatio = t.rtWords / Math.max(t.draftWords, 1);
  console.log(`\n${"═".repeat(60)}`);
  console.log(`Total: ${t.draftWords}w → ${t.rtWords}w (${totalRatio.toFixed(2)}x)`);
  console.log(`Issues (>1.2x or <0.8x): ${t.issues}`);

  if (results.issues.filter((i) => i.severity === "error").length > 0) {
    console.log("\nErrors:");
    for (const i of results.issues.filter((i) => i.severity === "error")) {
      console.log(`  ${i.msg}`);
    }
  }

  return t.issues;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  let draftPath: string | null = null;
  let rtPath: string | null = null;
  let projectInput: string | null = null;
  let compName: string | null = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project" && args[i + 1]) {
      projectInput = args[++i];
    } else if (args[i] === "--comp" && args[i + 1]) {
      compName = args[++i];
    } else if (!args[i].startsWith("--")) {
      if (!draftPath) draftPath = args[i];
      else rtPath = args[i];
    }
  }

  if (!draftPath) {
    console.error("Usage: node compare-composition.js <draft.md> <roundtrip.md>");
    console.error("       node compare-composition.js <draft.md> --project <id> --comp <name>");
    process.exit(1);
  }

  const draftMd = fs.readFileSync(draftPath, "utf8");
  let rtMd: string;

  if (rtPath) {
    rtMd = fs.readFileSync(rtPath, "utf8");
  } else if (projectInput) {
    // Fetch live and dump
    console.error("Fetching project...");
    const jwt = getDescriptJWT();
    const projectId = parseProjectId(projectInput)!;
    const backup = await createBackup(jwt, projectId);
    console.error(`Project: "${backup.project.name}"`);

    if (!compName) {
      console.error("Error: --comp <name> required when using --project");
      process.exit(1);
    }

    const { markdown } = dumpComposition(backup.doc, compositionOrExit(backup.doc.compositions ?? [], compName).name ?? compName);
    rtMd = markdown;
  } else {
    console.error("Need either a round-trip file or --project + --comp");
    process.exit(1);
  }

  const results = compareComposition(draftMd, rtMd!);
  const issues = printResults(results);
  process.exit(issues > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}

export { compareComposition, printResults };
