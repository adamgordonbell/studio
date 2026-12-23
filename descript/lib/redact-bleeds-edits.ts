/**
 * redact-bleeds-edits.ts — batch apply of the tau-cut-sound MUTES: the other speaker's word or
 * noise sliced at a cut that is clean on the clip's own speaker, where no spread can part them.
 *
 * The rule offers a mute (`redact` + `mutes`) only when the clip's speaker is quiet at the cut,
 * no spread fits, and the span is not speech the edit keeps (a word some clip of the composition
 * plays whole, or a word the sequence's text carries as that speaker's with no twin on the other
 * microphone). Silencing it leaves the clip's clean cut standing. The applied edit is the same
 * one the FST "Redact" button makes (`buildTrackRedactEdit`): length-preserving (gain:0 spacer),
 * reversible via restore/undo, comp timing untouched.
 *
 * Rows with a spread on offer are NOT muted here: the spread is the better fix (both speakers
 * stay whole) and is applied from the Problems panel or `descript problems resolve --spread`.
 * The clip's own sound (own-*) is never muted — that is the kept speech.
 *
 * Findings the editor dismissed in FST (`.fst-ignores/`) are skipped, including ones dismissed
 * under the retired tau-energy-cut name at the same cut. All mutes go through
 * `buildTrackRedactBatchEdits` as ONE applyEdits batch — spans in the same track tau merge into
 * one replaceTau, and the expensive full-episode `rebuildSequenceAlignment` runs once per
 * sequence instead of once per span (sequential applies cost ~10s each; the batch costs one).
 * A mute silences the track across every composition sharing the sequence; the composition
 * option only scopes WHICH findings are applied (same semantics as clicking the button in that
 * comp's problems panel).
 */

import { AT_EDGE } from "./coordinate-clock.js";
import type { TrackT } from "./clock-types.js";
import { tauCutSoundRule } from "./lint/rules/tau-cut-sound.js";
import { runRule } from "./lint/inputs.js";
import { issuesOf, type IssueData } from "./lint/types.js";
import { resolveTrackEnergyAsync } from "./audio/resolve-energy.js";
import type { AudioFetcher } from "./audio/audio-energy.js";
import { buildTrackRedactBatchEdits } from "./fst/edits.js";
import { applyEdits } from "./store/apply-edits.js";
import { trackByName, trackSaid, type TrackName } from "./id-types.js";
import { readIgnores, isIgnored } from "./fst/ignores.js";
import { formatTime } from "./utils.js";
import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";
import { cname, requireComposition } from "./pick-comp.js";

/** One mute lifted off a tau-cut-sound row. */
export interface BleedSpec {
  speaker: TrackName;
  s0: TrackT; // the sound's span on `speaker`'s own track (the row's `mutes` entry)
  s1: TrackT;
  /** what was sliced: their word, or their breath/noise */
  what: "word" | "noise";
  compName: string;
  compTime: number | null;
}

export interface RedactBleedsStats {
  compositionName: string;
  /** All tau-cut-sound findings, split into the ones with a mute on offer and the rest. */
  findings: { mute: number; listenFirst: number };
  ignored: number;
  /** After dedupe (the end of one clip and the start of the next can slice the same sound). */
  targets: number;
  /** of the targets: the other speaker's word / their breath or noise */
  byWhat: { word: number; noise: number };
  applied: number;
  /** Targets whose span no longer maps to a track clip (already redacted/edited). */
  skipped: { spec: BleedSpec; reason: string }[];
  bySpeaker: Record<string, { count: number; seconds: number }>;
  sample: { time: string; speaker: string; span: string }[];
}

export interface RedactBleedsOptions {
  compositionName?: string;
  /** Enables the ignore-list check, and names the project's label folder. */
  projectId?: string;
  /** Where the word labels are; default the project's own folder. */
  labelsDir?: string;
  /** Download fallback for per-track audio when no local WAVs exist. */
  fetchAudio?: AudioFetcher;
  ignoresDir?: string;
}

/** Filter lint issues to the rows with a mute on offer and dedupe the spans (pure — the
 *  testable core). */
export function selectBleedTargets(
  issues: readonly IssueData[],
  ignores: Parameters<typeof isIgnored>[0],
  compositionName?: string,
): { targets: BleedSpec[]; mute: number; listenFirst: number; ignored: number } {
  let mute = 0;
  let listenFirst = 0;
  let ignored = 0;
  const targets: BleedSpec[] = [];
  for (const { data: d } of issuesOf(issues, "tau-cut-sound")) {
    const m = d.redact ? d.mutes?.[0] : undefined;
    if (!m) {
      listenFirst++;
      continue;
    }
    mute++;
    if (compositionName && d.compName !== compositionName) continue;
    if (isIgnored(ignores, { rule: "tau-cut-sound", speaker: d.speaker, s0: d.srcStart, s1: d.srcEnd })) {
      ignored++;
      continue;
    }
    if (targets.some((t) => t.speaker === m.speaker && Math.abs(t.s0 - m.s0) <= AT_EDGE && Math.abs(t.s1 - m.s1) <= AT_EDGE)) continue; // the same sound at a cut of two compositions
    targets.push({
      speaker: m.speaker,
      s0: m.s0,
      s1: m.s1,
      what: d.category === "other-word" ? "word" : "noise",
      compName: d.compName,
      compTime: d.compTime,
    });
  }
  return { targets, mute, listenFirst, ignored };
}

export async function computeRedactBleedEdits(
  project: ResolvedProject,
  options: RedactBleedsOptions = {},
): Promise<{ project: ResolvedProject; stats: RedactBleedsStats; edits: Edit[] }> {
  const compositionName = options.compositionName ? cname(requireComposition(project.compositions, options.compositionName)) : undefined;
  const tracks = await resolveTrackEnergyAsync(project, { fetcher: options.fetchAudio });
  if (tracks.length === 0) {
    throw new Error("No per-track audio resolvable (no local WAVs and no download path) — cannot judge cuts");
  }

  // within the project's sequence scope (lib/sequence-twins.ts), as the tracks above are
  const issues = runRule(tauCutSoundRule, project.doc, {
    tracks,
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.labelsDir ? { labelsDir: options.labelsDir } : {}),
    ...(project.scope ? { scope: project.scope } : {}),
  });
  const ignores = options.projectId ? readIgnores(options.projectId, options.ignoresDir) : [];
  const { targets, mute, listenFirst, ignored } = selectBleedTargets(issues, ignores, compositionName);

  const { edits, skipped: skippedRaw } = buildTrackRedactBatchEdits(
    project,
    targets.map((t) => ({ track: trackByName(t.speaker), s0: t.s0, s1: t.s1 })),
  );
  const skipped: RedactBleedsStats["skipped"] = [];
  const bySpeaker: RedactBleedsStats["bySpeaker"] = {};
  let applied = 0;
  for (const t of targets) {
    const miss = skippedRaw.find((s) => `${trackSaid(s.spec.track)}:${s.spec.s0}:${s.spec.s1}` === `${t.speaker}:${t.s0}:${t.s1}`);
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
    compositionName: compositionName ?? "(all compositions)",
    findings: { mute, listenFirst },
    ignored,
    targets: targets.length,
    byWhat: { word: targets.filter((t) => t.what === "word").length, noise: targets.filter((t) => t.what === "noise").length },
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
