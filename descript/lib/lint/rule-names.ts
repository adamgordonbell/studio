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

/** The name of a rule that runs. */
export type LiveRule = (typeof RULE_NAMES)[number];

/** Where a rule that is gone went. */
interface Retired {
  now: LiveRule;
  /** The old rule's span was the stretch around the instant the new one files (a word, where the
   *  new row is the cut inside it), so the two match when the instant is inside the stretch. */
  held?: true;
}

/** Rules that are gone, each with the rule that reports the same thing now. Nothing on disk is
 *  rewritten: an ignore, a resolved row, a question or a remembered row stored under an old name is
 *  read as one of the current rule's (`currentRule`), wherever it is matched, timed or shown. So
 *  retiring or renaming a rule is one line here, and nobody's ignores come back.
 *
 *  - tau-energy-cut: replaced by tau-cut-sound, which carries its offers (mute, close seam, the
 *    spread, the move out to a dip). */
const RETIRED = {
  "tau-energy-cut": { now: "tau-cut-sound", held: true },
} as const satisfies Record<string, Retired>;
type RetiredRule = keyof typeof RETIRED;
export const RETIRED_RULE_NAMES = Object.keys(RETIRED) as readonly RetiredRule[];

/** Any name a stored finding can carry. */
export type RuleName = LiveRule | RetiredRule;

const retired = (rule: string): Retired | undefined => (Object.hasOwn(RETIRED, rule) ? RETIRED[rule as RetiredRule] : undefined);

/** The rule a finding's name means today; a name that is not a retired rule's is itself. */
export function currentRule(rule: RuleName): LiveRule;
export function currentRule(rule: string): string;
export function currentRule(rule: string): string {
  return retired(rule)?.now ?? rule;
}

/** Whether findings under this name are spanned by the stretch around the current rule's instant. */
export const holdsInstant = (rule: RuleName): boolean => retired(rule)?.held === true;

/** What a problems-panel row can carry: a lint rule, or `mark-<set>` for a review mark that
 *  rides the panel as a row. Questions asked of a row take this; anything stored takes RuleName. */
export type RowRule = RuleName | `mark-${string}`;

const NAMES: ReadonlySet<string> = new Set([...RULE_NAMES, ...RETIRED_RULE_NAMES]);

/** For a name arriving from outside the program (a request body, a file on disk). */
export const isRuleName = (s: unknown): s is RuleName => typeof s === "string" && NAMES.has(s);
