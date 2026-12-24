/**
 * lib/episode/step-words.ts — the words a composition and its draft differ in, counted by what they are.
 *
 * A build plays a clip from its first word to its last, so what somebody else says in between is heard
 * with it; and two lines a fraction of a second apart are one clip, so a word between them is heard too
 * (lib/build/merge-clips.ts). `build` counts these when it is done, `check` fails on them, and `pull`
 * writes them into the draft. A composition edited by hand differs in the same four ways.
 */

/** One place where they differ, in playing order. */
export interface WordPlace {
  /** 1-based line of the draft: the one the words are on, or run into, or come after */
  line: number;
  kind: "other speaker" | "run through" | "not played" | "other words";
  /** what the draft says there, and what is played: "" for nothing */
  draft: string;
  plays: string;
  /** how many words: the more of the two */
  words: number;
}

/** What the difference is. `around`: who says the words either side of it; `added`: who says each word only the
 *  composition has. */
export function kindOf(gone: number, added: readonly string[], around: readonly (string | undefined)[]): WordPlace["kind"] {
  if (!added.length) return "not played";
  if (gone) return "other words";
  const [a, b] = around;
  return a !== undefined && a === b && added.every((spk) => spk !== a) ? "other speaker" : "run through";
}

const SAYS: readonly [WordPlace["kind"], string][] = [
  ["other speaker", "said by the other speaker inside a line"],
  ["run through", "played and not in the draft"],
  ["not played", "in the draft and not played"],
  ["other words", "played as other words than the draft's"],
];

/** "4 word(s): 3 said by the other speaker inside a line, 1 in the draft and not played"; "" for none. */
export function countWords(places: readonly WordPlace[]): string {
  const of = (ps: readonly WordPlace[]) => ps.reduce((n, p) => n + p.words, 0);
  const by = SAYS.flatMap(([kind, says]) => { const n = of(places.filter((p) => p.kind === kind)); return n ? [`${n} ${says}`] : []; });
  return by.length ? `${of(places)} word(s): ${by.join(", ")}` : "";
}

const clip = (s: string, n = 100) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);
/** One place, for a list: `line 12: + "Mm-hmm" (the other speaker)`. */
export function describePlace({ line, kind, draft, plays }: WordPlace): string {
  const what = kind === "other words" ? `"${clip(draft)}" plays as "${clip(plays)}"` : kind === "not played" ? `- "${clip(draft)}"` : `+ "${clip(plays)}"${kind === "other speaker" ? " (the other speaker)" : ""}`;
  return `line ${line}: ${what}`;
}
