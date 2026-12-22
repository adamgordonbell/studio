#!/usr/bin/env tsx
/**
 * prune-audio.ts — Inspect and garbage-collect the audio cache.
 *
 * One cache, `~/.cache/studio/descript/audio` (STUDIO_AUDIO_CACHE), holding:
 *   - `<guid>.audio` / `.original.audio`  downloaded source audio (the big ones; re-download)
 *   - `peaks-*.16000.f32`                 decoded 16 kHz mono PCM (one ffmpeg run to rebuild)
 *   - `*.rms`                             RMS energy caches (recompute)
 *   - `mts/<asset>/<source>/<i>.mp4`      proxy fragments (re-download)
 *
 * Every entry is re-derivable, so eviction is cheap. The policy itself lives in
 * lib/audio-cache-dir.ts and runs automatically (after big writes, and at fst-serve boot):
 * idle-TTL on last-read time, then LRU down to a size cap. This CLI is the manual
 * handle on that same policy — see what's in there, preview a trim, or force one now.
 *
 * Usage:
 *   descript prune-audio                     # stats + what the default policy would drop
 *   descript prune-audio --prune             # apply the default policy (21d TTL, 12 GB cap)
 *   descript prune-audio --prune --days 7    # tighter TTL
 *   descript prune-audio --prune --max-gb 4  # tighter cap
 *   descript prune-audio --prune --days 0 --max-gb 4   # cap only, no TTL
 *
 * Without --prune nothing is deleted (the listing is a dry run of the same code path).
 * Untouched-ness is atime (verified live on APFS), with mtime as a floor for noatime mounts.
 */

import path from "node:path";
import { AUDIO_CACHE_DIR, audioCacheStats, trimAudioCache, type TrimVictim } from "../lib/audio-cache-dir.js";

const gb = (bytes: number) => (bytes / 1e9).toFixed(2) + " GB";
const mb = (bytes: number) => (bytes / 1e6).toFixed(1) + " MB";

function stats(): void {
  const st = audioCacheStats();
  if (st === null) {
    console.log(`Audio cache ${AUDIO_CACHE_DIR} does not exist yet — nothing to prune.`);
    return;
  }
  console.log(`Audio cache: ${AUDIO_CACHE_DIR}\n`);
  for (const v of st.classes) {
    console.log(
      `  ${v.name.padEnd(22)} ${gb(v.bytes).padStart(9)}  ${String(v.files).padStart(4)} files  ` +
        `coldest ${v.maxIdleDays.toFixed(0)}d`,
    );
  }
  console.log(`  ${"TOTAL".padEnd(22)} ${gb(st.bytes).padStart(9)}\n`);
}

function showVictims(victims: TrimVictim[]): void {
  const byReason = { tmp: 0, ttl: 0, cap: 0 };
  for (const v of victims) byReason[v.reason] += v.size;
  for (const [reason, bytes] of Object.entries(byReason)) {
    if (bytes === 0) continue;
    const n = victims.filter((v) => v.reason === reason).length;
    const label =
      reason === "tmp" ? "crashed writes" : reason === "ttl" ? "idle past TTL" : "over size cap (LRU)";
    console.log(`  ${label.padEnd(22)} ${gb(bytes).padStart(9)}  ${String(n).padStart(4)} files`);
  }
  console.log();
  for (const v of [...victims].sort((a, b) => b.size - a.size).slice(0, 12)) {
    console.log(
      `  ${mb(v.size).padStart(9)}  ${v.idleDays.toFixed(0).padStart(3)}d idle  ${v.reason.padEnd(3)}  ${path.basename(v.file)}`,
    );
  }
  if (victims.length > 12) console.log(`  … and ${victims.length - 12} more`);
}

function main(): void {
  const args = process.argv.slice(2);
  const has = (f: string) => args.includes(f);
  const val = (f: string): string | null => {
    const i = args.indexOf(f);
    return i >= 0 && args[i + 1] ? args[i + 1] : null;
  };
  const prune = has("--prune");
  const daysArg = val("--days");
  const maxGbArg = val("--max-gb");
  const opts = {
    dryRun: !prune,
    ...(daysArg !== null ? { ttlDays: parseFloat(daysArg) } : {}),
    ...(maxGbArg !== null ? { capBytes: parseFloat(maxGbArg) * 1e9 } : {}),
  };

  stats();
  const res = trimAudioCache(opts);
  if (res.victims.length === 0) {
    console.log(prune ? "Nothing to evict — cache is within policy." : "Policy would evict nothing — cache is within policy.");
    return;
  }
  console.log(`${prune ? "Deleting" : "[dry-run] would delete"} ${res.victims.length} file(s), freeing ${gb(res.bytesFreed)}:\n`);
  showVictims(res.victims);
  console.log(`\n${prune ? "Freed" : "Would free"} ${gb(res.bytesFreed)} — ${gb(res.bytesBefore)} → ${gb(res.bytesAfter)}.`);
  if (res.capHeldByLiveSet) {
    console.log("Still over the size cap: everything remaining was read in the last hour (active working set).");
  }
  if (!prune) console.log("Re-run with --prune to apply.");
}

main();
