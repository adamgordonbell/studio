/**
 * lint/rule-names.ts — every lint rule's name, as a type.
 *
 * A rule name is written in many places besides the rule itself: stored ignores, the resolved
 * log, history rows, the batch steps that pick out one rule's findings, the browser's row
 * handling. Typed `string`, a typo or a renamed rule compiles and silently matches nothing.
 * Typed `RuleName`, it is a compile error. test/rule-names holds this list to the registry.
 *
 * No imports, so the browser bundle can take it without pulling in the rules.
 */
export const RULE_NAMES = [
  "alignment-suspect-gap",
  "alignment-word-overlong",
  "anchor-location-fractional",
  "comp-components-unordered",
  "comp-draft-missing",
  "comp-shorten-gaps-flag",
  "comp-video-card-no-source",
  "doc-duplicate-card-layer-id",
  "doc-duplicate-effect-id",
  "doc-duplicate-scene-id",
  "seq-alignment-source-schema",
  "seq-breaks-not-ours",
  "seq-stored-vs-rebuilt",
  "seq-text-unpairable",
  "seq-transcript-drift",
  "seq-solo-word-dropped",
  "tau-contiguous-split",
  "tau-continuer",
  "tau-crosstalk",
  "tau-cut-sound",
  "tau-filler",
  "tau-id-unique",
  "track-duration-drift",
  "track-speaker-change-break",
  "tau-overhang",
  "tau-pertrack-source",
  "tau-silence",
  "tau-strike",
  "tau-suspect-gap",
  "tau-suspect-seam",
  "tau-suspect-sliver",
  "tau-text-drift",
  "tau-tight-seam",
  "tau-trim-candidate",
  "track-sync",
] as const;

/** Rules that are gone. No rule emits one, but ignores and resolved-log rows stored under its name
 *  are still read: the clock their span is on (lint/finding-span.ts), a resolved row's marker, an
 *  un-ignore from History. So the name stays a RuleName, and nothing registers it
 *  (test/rule-names).
 *
 *  - tau-energy-cut: replaced by tau-cut-sound, which carries its offers (mute, close seam, the
 *    spread, the move out to a dip). An ignore stored under it still dismisses the cut-sound row
 *    at the same cut (lib/fst/finding-id.ts `sameFinding`). */
export const RETIRED_RULE_NAMES = ["tau-energy-cut"] as const;

export type RuleName = (typeof RULE_NAMES)[number] | (typeof RETIRED_RULE_NAMES)[number];

/** What a problems-panel row can carry: a lint rule, or `mark-<set>` for a review mark that
 *  rides the panel as a row. Questions asked of a row take this; anything stored takes RuleName. */
export type RowRule = RuleName | `mark-${string}`;

const NAMES: ReadonlySet<string> = new Set([...RULE_NAMES, ...RETIRED_RULE_NAMES]);

/** For a name arriving from outside the program (a request body, a file on disk). */
export const isRuleName = (s: unknown): s is RuleName => typeof s === "string" && NAMES.has(s);
