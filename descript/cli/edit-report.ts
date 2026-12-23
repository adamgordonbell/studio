/**
 * cli/edit-report.ts — what `descript edit` and `fix-run` say an op did: an op's stats in, the lines
 * to print out. Knows nothing of the project, the op's code or the console.
 */

import type { ApplyEffectsStats } from "../lib/apply-effects-edits.js";
import type { ApplyStrikesStats } from "../lib/apply-strikes-edits.js";
import type { CreateCompositionStats } from "../lib/create-composition-edits.js";
import type { MergeContiguousStats } from "../lib/merge-contiguous-edits.js";
import type { RedactBleedsStats } from "../lib/redact-bleeds-edits.js";
import type { RemoveFillersStats, SilenceFillersStats } from "../lib/remove-fillers-edits.js";
import type { ResolveSliversStats } from "../lib/resolve-slivers-edits.js";
import { describeWordPicks, type AdoptRollupStats, type ResetBreaksStats } from "../lib/sequence-breaks.js";
import type { ResetWordsStats } from "../lib/sequence-words.js";
import type { SpeedSilenceStats } from "../lib/speed-silence.js";
import type { SpreadCrosstalkResult } from "../lib/spread-crosstalk-edits.js";
import type { TrimStats } from "../lib/trim-silence.js";
import type { RemoveContinuersStats } from "../lib/types.js";
import { formatTime, formatTimeTenths } from "../lib/utils.js";
import type { OperationName } from "./edit-plan.js";

/** Stats for the batch crosstalk auto-resolve (spread-crosstalk). */
export interface SpreadCrosstalkStats {
  rows: number;
  applied: number;
  totalSilence: number;
  skipped: { time: string; reason: string; text: string }[];
  /** Rows inside an applied neighbour's window — re-timed by it, not spread again. */
  covered?: { time: string; reason: string; text: string }[];
  sample: { time: string; dir: string; d: number; alt?: number; text: string }[];
  /** Applied rows whose direction is NOT the turn-consistent one (it had no viable plan). */
  fallbacks?: { time: string; reason: string; text: string }[];
}

/** What each op says it did. */
export interface OpStats extends Record<OperationName, object> {
  "create-composition": CreateCompositionStats;
  "apply-strikes": ApplyStrikesStats;
  "resolve-slivers": ResolveSliversStats;
  "merge-contiguous": MergeContiguousStats;
  "spread-crosstalk": SpreadCrosstalkStats;
  "spread-tight-seam": SpreadCrosstalkStats;
  "remove-continuers": RemoveContinuersStats;
  "remove-fillers": RemoveFillersStats;
  "silence-fillers": SilenceFillersStats;
  "redact-bleeds": RedactBleedsStats;
  "apply-effects": ApplyEffectsStats;
  "silence": TrimStats | SpeedSilenceStats;
  "reset-sequence-words": ResetWordsStats;
  "reset-sequence-breaks": ResetBreaksStats;
  "adopt-rollup": AdoptRollupStats;
}
export type OperationStats = OpStats[OperationName];

/** A spread batch's result → printable stats (spread-crosstalk + spread-tight-seam).
 *  `withTurn` tags each sample with its turn (crosstalk rows; tight-seam rows have none). */
export function spreadBatchStats(res: SpreadCrosstalkResult, withTurn: boolean): SpreadCrosstalkStats {
  const brief = (r: { s0: number; text: string }, reason: string) => ({ time: formatTimeTenths(r.s0), reason, text: r.text.slice(0, 40) });
  return {
    rows: res.rows.length,
    applied: res.applied.length,
    totalSilence: res.totalSilence,
    skipped: res.skipped.map((r) => brief(r, r.skip ?? "")),
    covered: res.covered.map((r) => brief(r, r.covered ?? "")),
    sample: res.applied
      .slice()
      .sort((a, b) => a.s0 - b.s0)
      .filter((_, i, a) => i % Math.max(1, Math.ceil(a.length / 15)) === 0)
      .flatMap((r) => {
        const done = r.applied;
        if (!done) return [];
        // the other direction's priced cost — the offer NOT applied (after an apply-time
        // fallback that is offers[0], not the last one)
        const alt = r.offers.find((o) => o.first !== done.first || o.second !== done.second);
        return [{
          time: formatTimeTenths(r.s0),
          dir: `${done.first}→${done.second}`,
          d: done.d,
          alt: alt?.d,
          text: withTurn ? `[${r.turnSub ?? r.turn ?? "?"}] ${r.text.slice(0, 40)}` : r.text.slice(0, 40),
        }];
      }),
    fallbacks: res.applied.flatMap((r) => (r.fallback ? [brief(r, r.fallback)] : [])),
  };
}

/** A spread batch's report. `noun` names the rows and the move ("crosstalk"/"spread",
 *  "tight-seam"/"nudge"); `withTurn` adds the against-the-turn listen list. */
function spreadReport(stats: SpreadCrosstalkStats, noun: { rows: string; move: string }, withTurn: boolean): string[] {
  const out: string[] = [];
  out.push(`\n${noun.rows} rows: ${stats.rows} → ${stats.applied} auto-spread, ${stats.covered?.length ?? 0} covered by a neighbouring spread, ${stats.skipped.length} skipped`);
  for (const c of stats.covered ?? []) out.push(`  covered ${c.time} "${c.text}" — ${c.reason}`);
  out.push(`Total silence injected: ${stats.totalSilence.toFixed(1)}s (each ${noun.move} revertible/jumpable in FST History)`);
  if (stats.fallbacks?.length) {
    out.push(withTurn ? `Applied AGAINST the turn direction (the logical one had no viable plan) — listen to these:` : `Applied in the other direction (the first failed):`);
    for (const f of stats.fallbacks) out.push(`  ${f.time} "${f.text}" — ${f.reason}`);
  }
  if (stats.skipped.length > 0) {
    out.push(`Skipped (guard — left for manual + revert):`);
    for (const s of stats.skipped) out.push(`  ${s.time} "${s.text}" — ${s.reason}`);
  }
  if (stats.sample.length > 0) {
    out.push(`Sample (time · direction · cost · [other direction's cost] · ${withTurn ? "[turn] " : ""}text):`);
    for (const s of stats.sample) {
      out.push(`  ${s.time}  ${s.dir}  ${s.d.toFixed(2)}s${s.alt != null ? ` (alt ${s.alt.toFixed(2)}s)` : ""}  "${s.text}"`);
    }
  }
  return out;
}

const REPORTS: { [K in OperationName]: (stats: OpStats[K]) => string[] } = {
  "create-composition": (stats) => {
    const out: string[] = [];
    out.push(`\nSequence: "${stats.sequenceName}" (${formatTime(Math.round(stats.duration))})`);
    out.push(`Composition: "${stats.compositionName}" ${stats.created ? "created" : "(dry run)"}`);
    return out;
  },
  "apply-strikes": (stats) => {
    const out: string[] = [];
    out.push(`\nComposition: "${stats.compositionName}" (${stats.tausBefore} taus)`);
    if (stats.wordsIn !== stats.wordsComp) {
      out.push(`⚠ word mismatch: struck file has ${stats.wordsIn} speech words, composition has ${stats.wordsComp}.`);
      out.push(`  The external step must ONLY add ~~ markers — re-dump with --strikes and re-strike.`);
    }
    out.push(`Strike regions in file: ${stats.strikeRegions}`);
    out.push(`Applied: ${stats.tausEdited} taus split → ${stats.blockedWords} words blocked (${stats.blockedSeconds.toFixed(1)}s)`);
    for (const s of stats.skipped) {
      out.push(`  skipped tau ${s.tauId} ("${s.text}"): ${s.reason}`);
    }
    if (stats.skipped.length > 0) {
      out.push(`Skipped taus are NOT applied — a drift early in the file cascades; fix the file, don't force.`);
    }
    out.push(`\nBlocked taus stay in the composition (muted + skipped) — review/unblock in Descript or FST.`);
    return out;
  },
  "resolve-slivers": (stats) => {
    const out: string[] = [];
    out.push(`\nComposition: "${stats.compositionName}" — ${stats.slivers} sliver(s)`);
    out.push(`   absorbed ${stats.absorbed} (${stats.bySide.prev} into the previous clip, ${stats.bySide.next} into the next) — ${stats.secondsPreserved.toFixed(2)}s kept in place`);
    out.push(`   deleted  ${stats.deleted} orphan trim stub(s) — comp ${stats.secondsDeleted.toFixed(2)}s shorter`);
    out.push(`   kept     ${stats.kept} harmless silence(s) — ${stats.pauses} piece(s) of a pause (info, nothing written), ${stats.kept - stats.pauses} dismissed in FST`);
    out.push(`   listen   ${stats.listen} — stay in the lint for an ear`);
    for (const s of stats.sample) out.push(`   ${s.time}  ${s.action.padEnd(6)} ${s.why}`);
    return out;
  },
  "merge-contiguous": (stats) => {
    const out: string[] = [];
    out.push(`\n${stats.runs} run(s) collapsed, ${stats.tausRemoved} tau(s) removed`);
    for (const c of stats.perComp) {
      out.push(`   ${c.comp}: ${c.runs} run(s), -${c.tausRemoved} taus (longest ${c.longest})`);
    }
    if (stats.blocked.length > 0) {
      const why = new Map<string, number>();
      for (const b of stats.blocked) why.set(b.reason, (why.get(b.reason) ?? 0) + 1);
      out.push(`   ${stats.blocked.length} seam(s) left alone:`);
      for (const [reason, n] of why) out.push(`     ${n}x ${reason}`);
    }
    return out;
  },
  "spread-crosstalk": (stats) => spreadReport(stats, { rows: "crosstalk", move: "spread" }, true),
  "spread-tight-seam": (stats) => spreadReport(stats, { rows: "tight-seam", move: "nudge" }, false),
  "remove-continuers": (stats) => {
    const out: string[] = [];
    out.push(`\nDetected ${stats.continuerCount} continuers (${stats.totalDuration.toFixed(1)}s):`);
    out.push(`  ${stats.transcribedCount} transcribed, ${stats.untranscribedCount} untranscribed`);
    for (const [name, info] of Object.entries(stats.bySpeaker)) {
      out.push(`  ${name}: ${info.count} continuers (${info.duration.toFixed(1)}s total)`);
      for (const sample of info.samples) {
        out.push(`    ${sample.time} (${sample.timeRaw}): "${sample.text}"`);
      }
      if (info.count > 15) out.push(`    ... and ${info.count - 15} more`);
    }
    if (stats.seqEdits !== undefined) {
      out.push(`Edited ${stats.seqEdits} sequences, ${stats.compEdits} compositions`);
    }
    if (stats.turnSkipped?.length) {
      out.push(`Kept ${stats.turnSkipped.length} bursts that start or end a real turn (floor switch — never cut):`);
      for (const k of stats.turnSkipped.slice(0, 15)) out.push(`    ${k.time} ${k.speaker}: "${k.text}"`);
    }
    return out;
  },
  "remove-fillers": (stats) => {
    const out: string[] = [];
    const d = stats.detected;
    const poolDesc = { "default": "all three tiers incl. imprint-rescued; conf=low skipped", "auto": "free hesitations", "seam-safe": "free like/right — reviewed", "word-safe": "near hesitations — ear-checked", "near-word": "near like/right — the FST filler chip, ear-checked" }[stats.pool] ?? stats.pool;
    out.push(`\nComposition: "${stats.compositionName}" (${stats.totalTaus} taus)`);
    out.push(`Detected: ${d.free} free, ${d.near} near, ${d.embedded} embedded (labels: .labels/)`);
    out.push(`Pool "${stats.pool}" candidates (${poolDesc}): ${stats.hesitationFree}` +
      (stats.lowConfSkipped > 0 ? ` (${stats.lowConfSkipped} low-conf — label suspect, skipped)` : "") +
      (stats.ignored > 0 ? ` (${stats.ignored} ignored in FST — skipped)` : ""));
    if (stats.underOther > 0) out.push(`Under the other speaker: ${stats.underOther} — never cut (it would take their words too); \`edit silence-fillers\` mutes them on their own track`);
    out.push(`In kept clips: ${stats.covered} → ${stats.tausEdited} clips edited, ${stats.timeSaved.toFixed(1)}s saved`);
    for (const [name, info] of Object.entries(stats.bySpeaker)) {
      out.push(`  ${name}: ${info.count} fillers (${info.seconds.toFixed(1)}s)`);
    }
    if (stats.sample.length > 0) {
      out.push(`Sample (source time):`);
      for (const s of stats.sample) out.push(`  ${s.time} ${s.speaker}: "${s.text}"`);
    }
    if (stats.pool === "auto") out.push(`\nreviewed tiers: FST-review a chip (Ignore = keep), then --pool seam-safe / --pool word-safe applies the rest.`);
    return out;
  },
  "silence-fillers": (stats) => {
    const out: string[] = [];
    out.push(`\nComposition: "${stats.compositionName}"`);
    out.push(`Pool fillers under the other speaker: ${stats.underOther}` +
      (stats.lowConfSkipped > 0 ? ` (${stats.lowConfSkipped} low-conf — label suspect, skipped)` : "") +
      (stats.ignored > 0 ? ` (${stats.ignored} ignored in FST — skipped)` : ""));
    out.push(`In kept clips: ${stats.covered} → ${stats.applied} silenced (length unchanged)`);
    for (const [name, info] of Object.entries(stats.bySpeaker)) out.push(`  ${name}: ${info.count} fillers (${info.seconds.toFixed(1)}s muted)`);
    for (const k of stats.skipped) out.push(`  skipped ${k.time} ${k.speaker} "${k.text}": ${k.reason}`);
    if (stats.sample.length > 0) {
      out.push(`Sample (clip time):`);
      for (const x of stats.sample) out.push(`  ${x.time} ${x.speaker}: "${x.text}"`);
    }
    out.push(`Every silence is reversible in FST (History, or drag the removed band back).`);
    return out;
  },
  "redact-bleeds": (stats) => {
    const out: string[] = [];
    const f = stats.findings;
    out.push(`\nScope: ${stats.compositionName}`);
    out.push(`tau-cut-sound findings: ${f.mute} with a mute on offer, ${f.listenFirst} without (never muted here: the clip's own sound, or a spread is the fix)`);
    if (stats.ignored > 0) out.push(`Ignored in FST — skipped: ${stats.ignored}`);
    out.push(`Redacted: ${stats.applied} of ${stats.targets} spans (${stats.byWhat.word} the other speaker's word, ${stats.byWhat.noise} their breath or noise)`);
    for (const [name, info] of Object.entries(stats.bySpeaker)) {
      out.push(`  ${name}: ${info.count} spans (${info.seconds.toFixed(2)}s silenced)`);
    }
    for (const s of stats.skipped) {
      out.push(`  skipped ${s.spec.speaker} ${s.spec.s0.toFixed(2)}-${s.spec.s1.toFixed(2)}s: ${s.reason}`);
    }
    if (stats.sample.length > 0) {
      out.push(`Sample (comp time · track · source span):`);
      for (const s of stats.sample) out.push(`  ${s.time} ${s.speaker} ${s.span}`);
    }
    out.push(`Every redact is reversible in FST (drag the removed band back / undo).`);
    return out;
  },
  "apply-effects": (stats) => {
    const out: string[] = [];
    out.push(`\n${stats.scenesModified} scenes modified, ${stats.scenesSkipped} already had effects`);
    out.push(`${stats.effectsAdded} effects added`);
    return out;
  },
  // the trim and the speed-up print their own reports as they plan
  "silence": () => [],
  "reset-sequence-words": (stats) => {
    const out: string[] = [];
    const where = stats.range ? ` between ${stats.range[0].toFixed(1)}s and ${stats.range[1].toFixed(1)}s` : "";
    out.push(`\nSequence "${stats.sequence}"${where}: ${stats.stretches} stretch${stats.stretches === 1 ? "" : "es"} where the stored words differ from ours (${stats.onlyStored} stored word${stats.onlyStored === 1 ? "" : "s"} → ${stats.onlyOurs} of ours), ${stats.comps} composition clip${stats.comps === 1 ? "" : "s"} re-rendered over them`);
    return out;
  },
  "reset-sequence-breaks": (stats) => {
    const out: string[] = [];
    const kinds = Object.entries(stats.byKind).map(([k, n]) => `${n} ${k}`).join(", ");
    const where = stats.range ? ` between ${stats.range[0].toFixed(1)}s and ${stats.range[1].toFixed(1)}s` : "";
    out.push(`\nSequence "${stats.sequence}"${where}: ${stats.changed} of ${stats.compared} separators differ from ours${kinds ? ` (${kinds})` : ""}`);
    if (stats.causes) out.push(`   by cause: ${stats.causes}`);
    if (stats.words.places > 0) {
      out.push(`   NOT touched: ${describeWordPicks(stats.words)}. This op sets separators only; reset-sequence-words sets the word picks.`);
    }
    return out;
  },
  "adopt-rollup": (stats) => {
    const out: string[] = [];
    out.push(`\nSequence "${stats.sequence}": rebuilt under roll-up rule ${stats.version}.`);
    if (stats.words.places > 0 || stats.separators > 0) {
      out.push(`   Against the stored text: ${describeWordPicks(stats.words)}; ${stats.separators} separator(s) differ.`);
      out.push("   A full rebuild: an undo barrier (History rows from before it can no longer be undone exactly).");
    } else {
      out.push(`   The stored text already is what rule ${stats.version} writes: nothing to commit, so no version is recorded.`);
    }
    return out;
  },
};

/** The lines that say what one op did (or, on a dry run, would do). */
export function formatOpStats<K extends OperationName>(op: K, stats: OpStats[K]): string[] {
  return REPORTS[op](stats);
}
