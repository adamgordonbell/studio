#!/usr/bin/env tsx
/**
 * find-drift.ts — find comp taus where audio length doesn't match
 * alignment word coverage (audio plays past last aligned word).
 *
 * Cross-references tau-overhang detection logic with per-ref breakdown,
 * so you can see drift hits grouped by which mediaRef they come from.
 *
 * Usage:
 *   tsx descript/cli/find-drift.ts <project-id> [--ref <id-prefix>] [--comp <name>]
 */

import { tauCompStarts } from "../lib/coordinate-clock.js";
import { getDescriptJWT, createBackup } from "../lib/descript-api.js";
import type { Tau, MediaRef, AlignmentWord } from "../lib/types.js";

const MAX_WORD_DURATION = 2.0;
const SLACK = 0.5;
const TAIL_PAD = 0.05;

function fmt(s: number): string {
  if (!isFinite(s) || s < 0) return "?";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${sec.toFixed(3).padStart(6, "0")}`;
  return `${m}:${sec.toFixed(3).padStart(6, "0")}`;
}

function clampedEnd(w: AlignmentWord): number {
  return Math.min(w.endTime, w.startTime + MAX_WORD_DURATION);
}

function findLastWordInRange(alignment: AlignmentWord[], offset: number, end: number): AlignmentWord | null {
  let last: AlignmentWord | null = null;
  for (const w of alignment) {
    if (w.startTime >= offset && w.startTime < end) last = w;
    else if (w.startTime >= end) break;
  }
  return last;
}

async function main() {
  const args = process.argv.slice(2);
  const projectId = args[0];
  const refFilter = args.includes("--ref") ? args[args.indexOf("--ref") + 1] : null;
  const compFilter = args.includes("--comp") ? args[args.indexOf("--comp") + 1] : null;

  if (!projectId) {
    console.error("Usage: tsx descript/cli/find-drift.ts <project-id> [--ref <id-prefix>] [--comp <name>]");
    process.exit(1);
  }

  const jwt = getDescriptJWT();
  const { doc } = await createBackup(jwt, projectId);

  const refs = doc.mediaLibrary?.mediaRefs ?? [];
  const refById = new Map<string, MediaRef>();
  for (const r of refs) refById.set(r.id, r);

  const comps = doc.compositions ?? [];

  // Collect issues, grouped by (comp, ref)
  type Hit = {
    compName: string;
    tauId: string;
    tauIdx: number;
    seqOffset: number;
    refId: string;
    refName: string;
    srcOffset: number;
    audioDur: number;
    lastWordEnd: number;  // source-clock
    overshoot: number;
    text: string;
  };
  const hits: Hit[] = [];

  for (const comp of comps) {
    const compName = comp.name ?? "(unnamed)";
    if (compFilter && compName !== compFilter) continue;

    const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
    const starts = tauCompStarts(taus); // was a bare duration sum: wrong after any sped-up clip
    let idx = 0;
    for (const tau of taus) {
      idx++;
      const seq = starts[idx - 1];
      const seg = tau.audioSegment;
      const dur = seg?.duration ?? 0;
      if (!seg?.mediaRefId || dur <= 0) {
        continue;
      }

      if (refFilter && !seg.mediaRefId.startsWith(refFilter)) {
        continue;
      }

      const ref = refById.get(seg.mediaRefId);
      const alignment = ref?.voiceover?.metadata?.alignment;
      if (!alignment || alignment.length === 0) {
        continue;
      }

      const end = seg.offset + dur;
      const last = findLastWordInRange(alignment, seg.offset, end);
      if (!last) {
        continue;
      }

      const sane = clampedEnd(last) + TAIL_PAD;
      const overshoot = end - sane;
      if (overshoot <= SLACK) {
        continue;
      }

      hits.push({
        compName,
        tauId: tau.id,
        tauIdx: idx,
        seqOffset: seq,
        refId: seg.mediaRefId,
        refName: ref?.displayName || ref?.name || seg.mediaRefId.substring(0, 8),
        srcOffset: seg.offset,
        audioDur: dur,
        lastWordEnd: clampedEnd(last),
        overshoot,
        text: (tau.text?.string ?? "").replace(/\s+/g, " ").trim().substring(0, 80),
      });
    }
  }

  // Group by (compName, refName)
  const byKey = new Map<string, Hit[]>();
  for (const h of hits) {
    const key = `${h.compName}  ←  ${h.refName}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(h);
  }

  for (const [key, hs] of byKey) {
    console.log(`\n${key}  (${hs.length} hit${hs.length > 1 ? "s" : ""})`);
    for (const h of hs) {
      console.log(
        `  tau#${h.tauIdx} ${h.tauId.substring(0, 8)} @ seq ${fmt(h.seqOffset)}` +
          `  src ${fmt(h.srcOffset)} → ${fmt(h.srcOffset + h.audioDur)}` +
          `  audio=${h.audioDur.toFixed(2)}s, words-end=${fmt(h.lastWordEnd)} (overshoot ${h.overshoot.toFixed(2)}s)` +
          (h.text ? `\n    text: "${h.text}"` : "  (no text)")
      );
    }
  }

  console.log(`\nTotal: ${hits.length} drift hit(s).`);
}

main().catch((e) => { console.error(e); process.exit(1); });
