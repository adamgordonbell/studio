#!/usr/bin/env tsx
/**
 * dump-ranges.ts — Dump the alignment words inside specified time ranges
 * for a live Descript project. Used to spot-check LLM boundary changes.
 *
 * Usage:
 *   npx tsx descript/scripts/dump-ranges.ts <project-id> <speaker> <start1>-<end1> [<start2>-<end2> ...]
 *
 * Example:
 *   npx tsx descript/scripts/dump-ranges.ts 6b69c94c-... host 39:54-40:12 39:44-40:12
 */

import { resolveProjectId } from "../cli/shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import type { AlignmentWord } from "../lib/types.js";
import { minutesAndSeconds } from "../lib/utils.js";

function parseTime(s: string): number {
  const [a, b] = s.split(":").map(Number);
  return b === undefined ? a : a * 60 + b;
}

function fmt(t: number): string {
  const [m, s] = minutesAndSeconds(t, 2);
  return `${String(m).padStart(2, "0")}:${s.padStart(5, "0")}`;
}

async function main() {
  const args = process.argv.slice(2);
  const [projectId, speakerArg, ...ranges] = args;
  if (!projectId || !speakerArg || ranges.length === 0) {
    console.error("Usage: tsx dump-ranges.ts <project-id> <speaker> <start>-<end> [<start>-<end> ...]");
    process.exit(1);
  }

  const speaker = speakerArg.toLowerCase();

  const { jwt } = await resolveProjectId(projectId);
  const store = new ProjectStore(jwt);
  const { project } = await store.load(projectId);

  // Look up speakerId for this speaker by reverse-walking voiceMap.byId.
  let speakerId: string | undefined;
  for (const [id, name] of project.voiceMap.byId) {
    if (name?.toLowerCase() === speaker) { speakerId = id; break; }
  }

  // Use the largest (combined) sequence alignment, filtered by speakerId.
  let alignment: AlignmentWord[] | null = null;
  let longest = 0;
  for (const seq of project.sequences) {
    if (seq.alignment.length > longest) {
      alignment = speakerId
        ? seq.alignment.filter((w) => w.speaker?.speakerId === speakerId)
        : seq.alignment;
      longest = seq.alignment.length;
    }
  }
  if (!alignment || alignment.length === 0) {
    // Fallback: per-track alignment
    longest = 0;
    for (const t of project.tracks) {
      if (t.alignment.length > longest) {
        alignment = t.alignment;
        longest = t.alignment.length;
      }
    }
  }
  if (!alignment) throw new Error(`No alignment for speaker "${speaker}"`);

  console.log(`Loaded alignment: ${alignment.length} words`);

  for (const range of ranges) {
    const [aStr, bStr] = range.split("-");
    const start = parseTime(aStr);
    const end = parseTime(bStr);
    const inside: string[] = [];
    const before: string[] = [];
    const after: string[] = [];
    for (const w of alignment) {
      if (w.endTime < start) before.push(w.word);
      else if (w.startTime > end) after.push(w.word);
      else inside.push(w.word);
    }
    const lead = before.slice(-4).join(" ");
    const tail = after.slice(0, 4).join(" ");
    console.log(`\n── ${range} (${fmt(start)}-${fmt(end)}, ${inside.length} words) ──`);
    console.log(`«${lead}» ${inside.join(" ")} «${tail}»`);
  }

  store.discard(projectId);
}

main().catch((e) => { console.error(e); process.exit(1); });
