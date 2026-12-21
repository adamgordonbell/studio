import type { RuleName } from "../lint/rule-names.js";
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
  /** a ready edge move rides on the row */
  moveEdge?: unknown;
  /** a spread that takes the other speaker's sound out of the cut rides on the row */
  spreadOut?: unknown;
}

/** Loud cuts quieter than this are clipped edges you mostly won't hear: Check, not Fix. */
export const LOUD_CUT_FIX_DB = -30;

const INFO_RULES = new Set([
  "tau-tight-seam",        // a tight turn on the raw tracks; most never reach the output
  "tau-silence",           // a long gap: pacing, not a defect
  "tau-contiguous-split",  // lossless merge, identical playback
  "tau-trim-candidate",
  "alignment-suspect-gap", // usually an intentional mute
  "alignment-word-overlong",
  "track-speaker-change-break", // paragraph spacing on a track: the sequence text is unchanged until a later cut
]);

function baseTier(i: TierInput): Tier {
  if (i.severity === "error") return "fix";
  switch (i.rule) {
    case "tau-crosstalk":   // an overlap the spread left: both voices at once
    case "tau-suspect-gap": // possible missing word
    case "comp-draft-missing": // words the draft keeps are not played
      return "fix";
    case "tau-energy-cut":
      if (i.redact) return "fix"; // the other voice is audible in this mic
      if (i.category === "flat-loud") return "check";
      return i.cutDb != null && i.cutDb < LOUD_CUT_FIX_DB ? "check" : "fix";
    case "tau-cut-sound":
      // Fix is for a row with its fix on it: a ready edge move. Two words spoken with no gap
      // have no better cut nearby (info); the rest need an ear or a spread (check).
      return i.moveEdge || i.spreadOut ? "fix" : i.category === "own-touching" ? "info" : "check";
    case "tau-continuer":   // a backchannel under the talker
    case "tau-filler":
    case "tau-suspect-seam":
      return "check";
    case "tau-suspect-sliver":
      // A piece of a pause (source in order, silence on every track, no track word) is info;
      // a wordless clip that fails those tests is a check whatever its plan. Unjudged (no
      // labels): absorb / delete / keep are planned and safe; only "listen" (or no plan) needs an ear.
      if (i.pause === true) return "info";
      if (i.pause === false) return "check";
      return i.sliverAction && i.sliverAction !== "listen" ? "info" : "check";
    // tiered below, by INFO_RULES and the seq- prefix
    case "alignment-suspect-gap":
    case "alignment-word-overlong":
    case "anchor-location-fractional":
    case "comp-components-unordered":
    case "comp-shorten-gaps-flag":
    case "comp-video-card-no-source":
    case "doc-duplicate-card-layer-id":
    case "doc-duplicate-effect-id":
    case "doc-duplicate-scene-id":
    case "seq-alignment-source-schema":
    case "seq-breaks-not-ours":
    case "seq-stored-vs-rebuilt":
    case "seq-text-unpairable":
    case "seq-transcript-drift":
    case "seq-solo-word-dropped":
    case "tau-contiguous-split":
    case "tau-id-unique":
    case "track-duration-drift":
    case "track-speaker-change-break":
    case "tau-overhang":
    case "tau-pertrack-source":
    case "tau-silence":
    case "tau-strike":
    case "tau-text-drift":
    case "tau-tight-seam":
    case "tau-trim-candidate":
    case "track-sync":
      break;
  }
  if (INFO_RULES.has(i.rule) || i.rule.startsWith("seq-")) return "info";
  return "check";
}

export function findingTier(i: TierInput): Tier {
  const t = baseTier(i);
  if (i.conf !== "low" || i.severity === "error") return t;
  return t === "fix" ? "check" : "info";
}
