/**
 * text-of-clip.ts — what a clip's text is: words, each with the separator after it, and what
 * stands before the first.
 *
 *   in      a clip's text, and the words it pairs with
 *   out     its parts (`clipTextOf`), a text from its parts (`printClipText`), the text of
 *           several clips as one (`joinTexts`), a text with other words in it (`reword`), or with
 *           the words it lacks (`fillIn`)
 *   owns    the blank a clip with no words holds, and which clip a separator goes with when a
 *           text is cut in two or two are joined
 *   not     which words a clip holds (lib/word-slice.ts), or where a new one is spelt
 *           (lib/store/carve.ts)
 *
 * The stored text is one string, and the app cuts and joins it as one. A separator is a fact
 * about two words side by side; cut between them, it stays with the first. So the last separator
 * of a text is what follows the clip: its ending. The laws, and where the app's own texts do not
 * keep them: docs/text-and-rollup-laws.md, test/clip-text-laws.test.ts.
 */
import { hasNonBlank } from "./app-clips.js";
import { extractWords, normalizeWord, pairTextWithAlignment, renderFormattedWords, type FormattedWord } from "./text/formatted-word.js";
import type { AlignmentWord } from "./types.js";

/** The text of a clip with no words: every clip must have some, and this is the app's
 *  (docs/document-format.md, "Splitting and trimming a clip"). */
export const BLANK = " ";

/** Nothing said and no punctuation: spaces and breaks only. */
export const isBlank = (text: string): boolean => !hasNonBlank(text);

export interface ClipText<W extends FormattedWord = FormattedWord> {
  /** Before the first word: nearly always "". A clip the app cut can start with the separator, or
   *  with the punctuation, of a word it no longer has. All of the text, when it has no words. */
  lead: string;
  /** Each with the separator after it, punctuation that stands alone included. */
  words: W[];
}

/** A text in its parts, given the words it pairs with (`pairTextWithAlignment`: they are its end). */
export const clipTextOf = <W extends FormattedWord>(text: string, words: W[]): ClipText<W> => ({ lead: text.slice(0, text.length - renderFormattedWords(words).length), words });

export const printClipText = ({ lead, words }: ClipText): string => lead + renderFormattedWords(words) || BLANK;

/** The separator after the last word; all of a blank text. */
export const endingOf = (text: string): string => /\s*$/.exec(text)?.[0] ?? "";

const startsWithWord = (text: string): boolean => normalizeWord(/^\S*/.exec(text)?.[0] ?? "") !== "";

/**
 * The text of clips side by side as the text of one. A clip with no words adds nothing, but for
 * one that holds a paragraph's end after a text with no ending. Two words never run together.
 */
export function joinTexts(texts: readonly string[]): string {
  let out = "";
  for (const text of texts) {
    const ended = out === "" || /\s$/.test(out);
    if (isBlank(text)) out += ended || text === BLANK ? "" : text;
    else out += !ended && startsWithWord(text) ? ` ${text}` : text;
  }
  return out || texts.find((t) => t !== "") || BLANK;
}

/** The clip's text now that it has these words: what stood before the first and its ending are the
 *  clip's, and stay. */
export function reword(text: string, words: readonly FormattedWord[]): string {
  if (words.length === 0) return endingOf(text) || BLANK;
  const lead = isBlank(text) ? "" : /^(?:\s|[^\w\s]+(?=\s))*/.exec(text)?.[0] ?? "";
  return lead + renderFormattedWords([...words]).trimEnd() + (isBlank(text) ? endingOf(text) || BLANK : endingOf(text));
}

/**
 * A text that lacks some of `spoken` with those put in as they are spelt there. What the text has
 * stays as it is, its ending at the end. Undefined when it has a word `spoken` does not, or has it
 * in another order: then it is not only short of words.
 */
export function fillIn(text: string, spoken: readonly AlignmentWord[]): string | undefined {
  const has = extractWords(text), mine = new Set<AlignmentWord>();
  for (const w of spoken) if (mine.size < has.length && has[mine.size] === normalizeWord(w.word)) mine.add(w);
  if (mine.size < has.length) return undefined;
  const { lead, words } = clipTextOf(text, pairTextWithAlignment(text, [...mine]));
  const own = new Map([...mine].map((w, i) => [w, words[i]]));
  const all = spoken.filter((w) => normalizeWord(w.word)).map((w) => own.get(w) ?? asSpelt(w));
  const last = all.at(-1);
  if (!last) return text || BLANK;
  // the ending is the text's, not that of the word that was its last
  const endWith = (w: FormattedWord, ending: string): FormattedWord => ({ ...w, trailing: w.trailing.replace(/\s*$/, ending) });
  const said = all.slice(0, -1).map((w) => (w === words.at(-1) ? endWith(w, BLANK) : w));
  return printClipText({ lead, words: [...said, endWith(last, endingOf(text))] });
}

const asSpelt = (w: AlignmentWord): FormattedWord => ({ bare: w.word, formatted: w.word, startTime: w.startTime, endTime: w.endTime, trailing: BLANK });
