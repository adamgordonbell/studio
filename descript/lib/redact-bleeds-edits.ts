/**
 * redact-bleeds-edits.ts — batch auto-apply for the tau-energy-cut REDACT-OTHER
 * findings (crosstalk bleed over a clean cut).
 *
 * The redact-other subset is the mechanically-safe slice of tau-energy-cut: the
 * lint emits it only when, at a cut face, one track's edge is dirty (sliced
 * mid-word) while a DIFFERENT track cuts clean AND carries the kept content —
 * i.e. the dirty track is bleeding over someone else's clean cut, and silencing
 * it leaves that clean cut standing. The applied edit is the same one the FST
 * "Redact" button makes (`buildTrackRedactEdit`): length-preserving (gain:0
 * spacer), reversible via restore/undo, comp timing untouched.
 *
 * The other categories (within-reach / phrase-reach / flat-loud) are never
 * auto-applied — there the flagged word IS the kept speech, and a redact would
 * delete content. Those stay listen-first in the FST panel.
 *
 * Findings the editor dismissed in FST (`.fst-ignores/`) are skipped. All
 * redacts go through `buildTrackRedactBatchEdits` as ONE applyEdits batch —
 * spans in the same track tau merge into one replaceTau, and the expensive
 * full-episode `rebuildSequenceAlignment` runs once per sequence instead of
 * once per span (sequential applies cost ~10s each; the batch costs one).
 * A redact silences the track across every composition sharing the sequence;
 * the composition option only scopes WHICH findings are applied (same
 * semantics as clicking the button in that comp's problems panel).
 */

import { trackSpanOf } from "./lint/finding-span.js";
import type { TrackT } from "./clock-types.js";
import { tauEnergyCutRule } from "./lint/rules/tau-energy-cut.js";
import { runRule } from "./lint/inputs.js";
import { issuesOf, type IssueData } from "./lint/types.js";
import { resolveTrackEnergyAsync, resolveSourceAudio } from "./audio/resolve-energy.js";
import type { AudioFetcher } from "./audio/audio-energy.js";
import { buildTrackRedactBatchEdits } from "./fst/edits.js";
import { applyEdits } from "./store/apply-edits.js";
import { readIgnores, isIgnored } from "./fst/ignores.js";
import { formatTime } from "./utils.js";
import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";

/** One redact target lifted off a lint issue's data payload. */
export interface BleedSpec {
  speaker: string;
  s0: TrackT; // the bleeding word's full span on `speaker`'s own track (tau-energy-cut's span)
  s1: TrackT;
  compName: string;
  compTime: number | null;
}

export interface RedactBleedsStats {
  compositionName: string;
  /** All tau-energy-cut findings, split into the auto-appliable subset and the rest. */
  findings: { redactOther: number; listenFirst: number };
  ignored: number;
  /** After dedupe (start/end faces of adjacent clips flag the same word). */
  targets: number;
  applied: number;
  /** Targets whose span no longer maps to a track clip (already redacted/edited). */
  skipped: { spec: BleedSpec; reason: string }[];
  bySpeaker: Record<string, { count: number; seconds: number }>;
  sample: { time: string; speaker: string; span: string }[];
}

export interface RedactBleedsOptions {
  compositionName?: string;
  /** Enables the ignore-list check + the local source-WAV manifest lookup. */
  projectId?: string;
  /** Download fallback for per-track audio when no local WAVs exist. */
  fetchAudio?: AudioFetcher;
  ignoresDir?: string;
}

/** Filter lint issues to the auto-appliable redact-other set and dedupe the
 *  word spans (pure — the testable core). */
export function selectBleedTargets(
  issues: readonly IssueData[],
  ignores: Parameters<typeof isIgnored>[0],
  compositionName?: string,
): { targets: BleedSpec[]; redactOther: number; listenFirst: number; ignored: number } {
  let redactOther = 0;
  let listenFirst = 0;
  let ignored = 0;
  const seen = new Set<string>();
  const targets: BleedSpec[] = [];
  for (const { data: d } of issuesOf(issues, "tau-energy-cut")) {
    const span = trackSpanOf(d); // a redact silences one track: only a track-time span will do
    if (!d.redact || !span || !d.speaker) {
      listenFirst++;
      continue;
    }
    redactOther++;
    if (compositionName && d.compName !== compositionName) continue;
    if (isIgnored(ignores, { rule: "tau-energy-cut", speaker: d.speaker, s0: span.t0, s1: span.t1 })) {
      ignored++;
      continue;
    }
    const key = `${d.speaker}:${span.t0.toFixed(3)}:${span.t1.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      speaker: d.speaker,
      s0: span.t0,
      s1: span.t1,
      compName: d.compName ?? "?",
      compTime: d.compTime ?? null,
    });
  }
  return { targets, redactOther, listenFirst, ignored };
}

export async function computeRedactBleedEdits(
  project: ResolvedProject,
  options: RedactBleedsOptions = {},
): Promise<{ project: ResolvedProject; stats: RedactBleedsStats; edits: Edit[] }> {
  // Per-track energy: local WAVs when the manifest knows them, else download.
  const sources = options.projectId ? resolveSourceAudio(undefined, options.projectId) : [];
  const tracks = await resolveTrackEnergyAsync(project, { sources, fetcher: options.fetchAudio });
  if (tracks.length === 0) {
    throw new Error("No per-track audio resolvable (no local WAVs and no download path) — cannot judge cuts");
  }

  // within the project's sequence scope (lib/sequence-twins.ts), as the tracks above are
  const issues = runRule(tauEnergyCutRule, project.doc, { tracks, ...(project.scope ? { scope: project.scope } : {}) });
  const ignores = options.projectId ? readIgnores(options.projectId, options.ignoresDir) : [];
  const { targets, redactOther, listenFirst, ignored } = selectBleedTargets(issues, ignores, options.compositionName);

  const { edits, skipped: skippedRaw } = buildTrackRedactBatchEdits(
    project,
    targets.map((t) => ({ speaker: t.speaker, s0: t.s0, s1: t.s1 })),
  );
  const skipped: RedactBleedsStats["skipped"] = [];
  const bySpeaker: RedactBleedsStats["bySpeaker"] = {};
  let applied = 0;
  for (const t of targets) {
    const miss = skippedRaw.find((s) => `${s.spec.speaker}:${s.spec.s0}:${s.spec.s1}` === `${t.speaker}:${t.s0}:${t.s1}`);
    if (miss) {
      skipped.push({ spec: t, reason: miss.reason });
      continue;
    }
    applied++;
    const e = (bySpeaker[t.speaker] ??= { count: 0, seconds: 0 });
    e.count++;
    e.seconds += t.s1 - t.s0;
  }
  const cur = applied > 0 ? applyEdits(project, edits, { share: true }) : project;

  const stats: RedactBleedsStats = {
    compositionName: options.compositionName ?? "(all compositions)",
    findings: { redactOther, listenFirst },
    ignored,
    targets: targets.length,
    applied,
    skipped,
    bySpeaker,
    sample: targets.slice(0, 12).map((t) => ({
      time: t.compTime != null ? formatTime(t.compTime) : "-",
      speaker: t.speaker,
      span: `${t.s0.toFixed(2)}-${t.s1.toFixed(2)}s (${(t.s1 - t.s0).toFixed(2)}s)`,
    })),
  };
  return { project: cur, stats, edits: applied > 0 ? edits : [] };
}
