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
  "comp-music-gap",
  "comp-music-level",
  "comp-music-repeats",
  "comp-video-card-no-source",
  "doc-duplicate-id",
  "seq-alignment-source-schema",
  "seq-breaks-not-ours",
  "seq-stored-vs-rebuilt",
  "seq-text-unpairable",
  "seq-transcript-drift",
  "tau-contiguous-split",
  "tau-crosstalk",
  "tau-cut-sound",
  "tau-filler",
  "track-duration-drift",
  "track-speaker-change-break",
  "tau-pertrack-source",
  "tau-room-hole",
  "tau-room-noise",
  "tau-run-on",
  "tau-silence",
  "tau-strike",
  "tau-suspect-gap",
  "tau-suspect-seam",
  "tau-suspect-sliver",
  "tau-text-drift",
  "tau-tight-seam",
  "track-sync",
] as const;

/** The name of a rule that runs. */
export type LiveRule = (typeof RULE_NAMES)[number];

/** Where a rule that is gone went. */
interface Retired {
  now: LiveRule;
  /** The category of the current rule's findings the old rule was. */
  category?: string;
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
 *    spread, the move out to a dip).
 *  - tau-continuer: one scan and one classifier filed an overlap here or under tau-crosstalk by its
 *    turn, and an edit beside it changes the turn. Now a category of tau-crosstalk.
 *  - tau-overhang: a clip that plays on past an overlong word, which the word's own finding now names.
 *  - tau-id-unique and the four doc-duplicate-…-id: one rule for every id two objects share, whose
 *    category is the kind of object. */
const RETIRED = {
  "tau-energy-cut": { now: "tau-cut-sound", held: true },
  "tau-continuer": { now: "tau-crosstalk", category: "continuer" },
  "tau-overhang": { now: "alignment-word-overlong" },
  "tau-id-unique": { now: "doc-duplicate-id", category: "tau" },
  "doc-duplicate-scene-id": { now: "doc-duplicate-id", category: "scene" },
  "doc-duplicate-card-layer-id": { now: "doc-duplicate-id", category: "card-layer" },
  "doc-duplicate-effect-id": { now: "doc-duplicate-id", category: "effect" },
  "doc-duplicate-marker-id": { now: "doc-duplicate-id", category: "marker" },
} as const satisfies Record<string, Retired>;
type RetiredRule = keyof typeof RETIRED;
export const RETIRED_RULE_NAMES = Object.keys(RETIRED) as readonly RetiredRule[];

/** Rules that are gone with nothing in their place. A History row stored under one is still read, shown and
 *  undone. A dismissal or a question under one matches no finding, so it hides nothing: another rule's row
 *  at the same spot is that rule's own. `--rule` refuses the name. */
export const GONE_RULE_NAMES = ["tau-trim-candidate", "track-clip-unproven", "comp-shorten-gaps-flag", "seq-solo-word-dropped"] as const;
type GoneRule = (typeof GONE_RULE_NAMES)[number];

/** Any name a stored finding can carry. */
export type RuleName = LiveRule | RetiredRule | GoneRule;

const retired = (rule: string): Retired | undefined => (Object.hasOwn(RETIRED, rule) ? RETIRED[rule as RetiredRule] : undefined);

/** The rule a finding's name means today; a name that is not a retired rule's is itself. */
export function currentRule(rule: RuleName): LiveRule | GoneRule;
export function currentRule(rule: string): string;
export function currentRule(rule: string): string {
  return retired(rule)?.now ?? rule;
}

/** What a rule name someone typed asks for: a rule's findings, or one category of them
 *  (`tau-continuer`). */
export const ruleAsked = (name: string): { rule: string; category?: string } => {
  const old = retired(name);
  return old ? { rule: old.now, ...(old.category ? { category: old.category } : {}) } : { rule: name };
};

/** A stored finding's category: its own, or the one the name it was stored under stood for. An
 *  overlap stored before the merge under tau-crosstalk was crosstalk. */
export const storedCategory = (f: { rule: string; category?: string }): string | undefined =>
  f.category ?? retired(f.rule)?.category ?? (f.rule === "tau-crosstalk" ? "crosstalk" : undefined);

/** Rules whose `speaker` says something of the finding that an edit beside it can change (who talks
 *  over whom), so it is no part of which finding it is: the span on the recordings is. */
const SPEAKER_CAN_CHANGE: ReadonlySet<string> = new Set<LiveRule>(["tau-crosstalk"]);
/** The speaker as part of a finding's identity: "" where there is none or it is not one. */
export const identitySpeaker = (f: { rule: string; speaker?: string }): string => (SPEAKER_CAN_CHANGE.has(currentRule(f.rule)) ? "" : (f.speaker ?? ""));

/** Whether findings under this name are spanned by the stretch around the current rule's instant. */
export const holdsInstant = (rule: RuleName): boolean => retired(rule)?.held === true;

/** What a problems-panel row can carry: a lint rule, or `mark-<set>` for a review mark that
 *  rides the panel as a row. Questions asked of a row take this; anything stored takes RuleName. */
export type RowRule = RuleName | `mark-${string}`;

const NAMES: ReadonlySet<string> = new Set([...RULE_NAMES, ...RETIRED_RULE_NAMES, ...GONE_RULE_NAMES]);

/** Nothing reports under this name, and nothing took it over. */
export const isGoneRule = (s: string): s is GoneRule => (GONE_RULE_NAMES as readonly string[]).includes(s);

/** For a name arriving from outside the program (a request body, a file on disk). */
export const isRuleName = (s: unknown): s is RuleName => typeof s === "string" && NAMES.has(s);
