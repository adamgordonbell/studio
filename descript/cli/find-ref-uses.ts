#!/usr/bin/env tsx
/**
 * find-ref-uses.ts — list every comp tau that references a given mediaRefId.
 *
 * Usage:
 *   tsx descript/cli/find-ref-uses.ts <project-id> <ref-id-or-prefix>
 */

import { tauCompStarts } from "../lib/coordinate-clock.js";
import { getDescriptJWT, createBackup } from "../lib/descript-api.js";
import type { Tau } from "../lib/types.js";

function fmt(s: number): string {
  if (!isFinite(s) || s < 0) return "?";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${sec.toFixed(3).padStart(6, "0")}`;
  return `${m}:${sec.toFixed(3).padStart(6, "0")}`;
}

async function main() {
  const [projectId, refMatch] = process.argv.slice(2);
  if (!projectId || !refMatch) {
    console.error("Usage: tsx descript/cli/find-ref-uses.ts <project-id> <ref-id-or-prefix>");
    process.exit(1);
  }

  const jwt = getDescriptJWT();
  const { doc } = await createBackup(jwt, projectId);

  const refs = doc.mediaLibrary?.mediaRefs ?? [];
  const matchingRefs = refs.filter((r) => r.id === refMatch || r.id.startsWith(refMatch));
  if (matchingRefs.length === 0) {
    console.error(`\nNo mediaRef matches "${refMatch}". Available refs:`);
    for (const r of refs) {
      const name = r.displayName || r.name || "?";
      console.error(`  ${r.id}  ${name}`);
    }
    process.exit(1);
  }
  if (matchingRefs.length > 1) {
    console.error(`Ambiguous "${refMatch}":`);
    for (const r of matchingRefs) console.error(`  ${r.id}  ${r.displayName || r.name || ""}`);
    process.exit(1);
  }
  const target = matchingRefs[0];
  const targetName = target.displayName || target.name || target.id;

  console.log(`\nTarget ref: ${target.id}  "${targetName}"\n`);

  const comps = doc.compositions ?? [];
  let total = 0;
  for (const comp of comps) {
    const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
    const starts = tauCompStarts(taus); // was a bare duration sum: wrong after any sped-up clip
    let count = 0;
    const lines: string[] = [];
    let idx = 0;
    for (const t of taus) {
      idx++;
      const seg = t.audioSegment;
      const dur = seg?.duration ?? 0;
      const seq = starts[idx - 1];
      if (seg?.mediaRefId === target.id) {
        const snippet = (t.text?.string ?? "").replace(/\s+/g, " ").trim().substring(0, 80);
        lines.push(
          `  tau#${idx} @ seq ${fmt(seq)}  src ${fmt(seg.offset ?? 0)} +${dur.toFixed(2)}s` +
            (snippet ? `  — "${snippet}"` : "")
        );
        count++;
      }
    }
    const compName = comp.name ?? "(unnamed)";
    if (count > 0) {
      console.log(`composition "${compName}" — ${count} tau(s):`);
      for (const l of lines) console.log(l);
      console.log("");
      total += count;
    } else {
      console.log(`composition "${compName}" — 0 taus reference this ref`);
    }
  }
  console.log(`\nTotal: ${total} tau(s) across ${comps.length} composition(s).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
