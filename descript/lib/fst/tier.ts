import { currentRule, isGoneRule, storedCategory, type LiveRule, type RuleName } from "../lint/rule-names.js";
import { ADDED_GAP } from "../lint/added-gap.js";
/**
 * tier.ts — how urgent a finding is, as one of three tiers the problems panel filters by.
 *
 *   fix   — you will hear it: two voices at once, a clipped word, a missing word, a bleed.
 *   check — you might hear it; listen and decide: fillers, continuers, no-breath seams.
 *   info  — probably fine, or not something you hear: sequence prep, planned slivers.
 *
 * The tier comes from the rule and its sub-type. Word-label confidence then moves a row
 * DOWN one tier when the label is low-confidence (the finding may not be real), so confidence
 * is not its own filter. "rescued" (imprint-vouched) keeps its tier and shows a badge.
 * An `error` severity is a definite document defect and is always `fix`.
 *
 * Design and the draft5 counts it was tuned on: docs/fst-triage-design.md.
 */

export type Tier = "fix" | "check" | "info";

export interface TierInput {
  rule: RuleName;
  severity?: string;
  category?: string;
  conf?: string;
  redact?: boolean;
  cutDb?: number;
  sliverAction?: string;
  /** tau-suspect-sliver's pause verdict (lib/pause-piece.ts); absent = not judged */
  pause?: boolean;
  /** the clips that play past an overlong word */
  plays?: readonly unknown[];
  /** tau-room-hole: a pause put into the composition */
  addedGap?: boolean;
  /** a ready edge move rides on the row */
  moveEdge?: unknown;
  /** a spread that takes the other speaker's sound out of the cut rides on the row */
  spreadOut?: unknown;
}

const INFO_RULES: ReadonlySet<LiveRule> = new Set<LiveRule>([
  "tau-tight-seam",        // a tight turn on the raw tracks; most never reach the output
  "tau-silence",           // a long gap: pacing, not a defect
  "tau-contiguous-split",  // lossless merge, identical playback
  "alignment-suspect-gap", // usually an intentional mute
  "comp-music-gap", // most of an episode has none, and is meant to
  "track-speaker-change-break", // paragraph spacing on a track: the sequence text is unchanged until a later cut
]);

function baseTier(i: TierInput): Tier {
  if (i.severity === "error") return "fix";
  const rule = currentRule(i.rule);
  if (isGoneRule(rule)) return "check"; // a stored entry's
  switch (rule) {
    case "tau-crosstalk":
      // an overlap the spread left is both voices at once; a continuer is a backchannel under the talker
      return storedCategory(i) === "continuer" ? "check" : "fix";
    case "tau-suspect-gap": // possible missing word
    case "comp-draft-missing": // words the draft keeps are not played
      return "fix";
    case "tau-cut-sound":
      // Every cut through a sound is Fix (the owner's call, 2026-12-21): a sliced sound is
      // audible, with or without a ready move, spread or mute on the row.
      return "fix";
    case "tau-room-hole":
      return i.addedGap ? ADDED_GAP.tier : "check";
    case "tau-filler":
    case "tau-room-noise":
    case "tau-suspect-seam":
    case "tau-run-on":
    case "comp-music-repeats":
    case "comp-music-level":
      return "check";
    case "tau-suspect-sliver":
      // A piece of a pause (source in order, silence on every track, no track word) is info;
      // a wordless clip that fails those tests is a check whatever its plan. Unjudged (no
      // labels): absorb / delete / keep are planned and safe; only "listen" (or no plan) needs an ear.
      if (i.pause === true) return "info";
      if (i.pause === false) return "check";
      return i.sliverAction && i.sliverAction !== "listen" ? "info" : "check";
    case "alignment-word-overlong":
      return i.plays?.length ? "check" : "info"; // heard only where a clip plays on past it
    // tiered below, by INFO_RULES and the seq- prefix
    case "alignment-suspect-gap":
    case "anchor-location-fractional":
    case "comp-components-unordered":
    case "comp-music-gap":
    case "comp-video-card-no-source":
    case "doc-duplicate-id":
    case "seq-alignment-source-schema":
    case "seq-breaks-not-ours":
    case "seq-stored-vs-rebuilt":
    case "seq-text-unpairable":
    case "seq-transcript-drift":
    case "tau-contiguous-split":
    case "track-duration-drift":
    case "track-speaker-change-break":
    case "tau-pertrack-source":
    case "tau-silence":
    case "tau-strike":
    case "tau-text-drift":
    case "tau-tight-seam":
    case "track-sync":
      break;
  }
  if (INFO_RULES.has(rule) || rule.startsWith("seq-")) return "info";
  return "check";
}

export function findingTier(i: TierInput): Tier {
  const t = baseTier(i);
  if (i.conf !== "low" || i.severity === "error") return t;
  return t === "fix" ? "check" : "info";
}
