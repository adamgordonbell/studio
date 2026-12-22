#!/usr/bin/env tsx
/**
 * prune-cache.ts — Inspect and prune the embeddings + LLM response cache.
 *
 * The cache (lib/.embedding-cache.db) is content-addressed and grows without
 * bound. Each row tracks `last_used` (bumped on every cache hit), so we can
 * drop entries that haven't been touched in a while — embeddings of old drafts,
 * superseded model responses, one-off experiments.
 *
 * Usage:
 *   descript prune-cache                       # show stats only (no deletion)
 *   descript prune-cache --prune               # delete rows unused for 30+ days (default)
 *   descript prune-cache --days 7              # delete rows unused for 7+ days
 *   descript prune-cache --prune --dry-run     # show what the default prune would delete
 *   descript prune-cache --days 0 --llm-model claude-sonnet-4-20250514
 *                                              # drop a specific stale model now
 *   descript prune-cache --prune --embeddings-only   # only the big table
 *   descript prune-cache --prune --llm-only          # only LLM responses
 *
 * Pruning runs when --prune or --days is given (--days sets the age and implies
 * pruning); otherwise this only prints stats. Default age is 30 days — old
 * enough that anything still in active use has been re-touched since. Deletion
 * always runs VACUUM after, which rewrites the whole DB file once to reclaim disk.
 */

import { commandFlags } from "./flags.js";
import { cacheStats, pruneCache, CACHE_DB_PATH } from "../lib/text/embed-utils.js";

/** Default prune age: drop entries not used in the last month. */
const DEFAULT_PRUNE_DAYS = 30;

function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

function fmtAge(ms: number | null, now: number): string {
  if (ms == null) return "—";
  const days = (now - ms) / 86_400_000;
  if (days < 1) return "<1d";
  return `${days.toFixed(0)}d ago`;
}

function main(): void {
  const { options } = commandFlags({ values: ["days", "llm-model"], booleans: ["prune", "dry-run", "embeddings-only", "llm-only"] });
  const now = Date.now();

  const stats = cacheStats();
  console.log(`\nCache: ${CACHE_DB_PATH}`);
  console.log(`File size: ${fmtBytes(stats.fileBytes)}\n`);
  console.log(`embeddings: ${stats.embeddings.rows} rows, ${fmtBytes(stats.embeddings.bytes)} (oldest used ${fmtAge(stats.embeddings.oldestMs, now)})`);
  console.log(`llm_calls:`);
  for (const m of stats.llmByModel) {
    console.log(`  ${m.model}: ${m.rows} rows (oldest used ${fmtAge(m.oldestMs, now)})`);
  }

  const wantPrune = "prune" in options || "days" in options;
  if (!wantPrune) {
    console.log(`\nStats only. Pass --prune to delete entries unused for ${DEFAULT_PRUNE_DAYS}+ days, or --days N for a custom age.`);
    return;
  }

  const days = options.days ? parseInt(options.days, 10) : DEFAULT_PRUNE_DAYS;
  if (Number.isNaN(days) || days < 0) {
    console.error(`Invalid --days: ${options.days}`);
    process.exit(1);
  }
  const cutoffMs = now - days * 86_400_000;
  const dryRun = "dry-run" in options;
  const embeddingsOnly = "embeddings-only" in options;
  const llmOnly = "llm-only" in options;
  const llmModels = options["llm-model"] ? [options["llm-model"]] : undefined;

  const res = pruneCache({
    cutoffMs,
    dryRun,
    embeddings: !llmOnly,
    llm: !embeddingsOnly,
    llmModels,
  });

  const verb = dryRun ? "Would delete" : "Deleted";
  console.log(`\n${verb} (unused ${days}+ days${llmModels ? `, model=${llmModels[0]}` : ""}):`);
  if (!llmOnly) console.log(`  embeddings: ${res.embeddingsDeleted}`);
  if (!embeddingsOnly) console.log(`  llm_calls:  ${res.llmDeleted}`);

  if (dryRun) {
    console.log(`\n--dry-run: nothing changed. Re-run without --dry-run to apply (will VACUUM).`);
  } else if (res.embeddingsDeleted > 0 || res.llmDeleted > 0) {
    const after = cacheStats();
    console.log(`\nVACUUMed. File size: ${fmtBytes(stats.fileBytes)} → ${fmtBytes(after.fileBytes)}`);
  } else {
    console.log(`\nNothing matched — no changes.`);
  }
}

main();
