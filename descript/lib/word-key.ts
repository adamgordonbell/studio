/**
 * lib/word-key.ts — the one rule two words are compared by.
 *
 * Whether a draft says what the transcript says, whether a composition plays what the draft says,
 * whether a file still describes the same words: every such comparison keys each word with this.
 * The text itself is never changed; a key is only what two words are compared by.
 *
 *   - case is folded;
 *   - a curly apostrophe (‘ ’) is the straight one (');
 *   - an apostrophe at the start or end of a word is not part of it (`'Cause` = `Cause`,
 *     `players'` = `players`), one inside it is (`we're` ≠ `were`, `it's` ≠ `its`);
 *   - a hyphen or dash splits a word (`well-known` is `well`, `known`);
 *   - any other character but a-z and 0-9 is dropped (`$1,500` → `1500`, `e.g.` → `eg`, `café` →
 *     `caf`), and a word with nothing left is no word.
 *
 * The rule's table is `episode-format/conformance/words/word-keys.json`; the Python side
 * (`episode_format.word_key`) is held to it as well.
 */

const DASHES = /[-–—]+/g;

/** The key of one word (no white space or dash in it): "" when it is no word. */
export function wordKey(word: string): string {
  return word
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9']/g, "")
    .replace(/^'+|'+$/g, "");
}

/** Hyphens and dashes as word breaks (a space each run), the text otherwise as it was. */
export function splitHyphens(text: string): string {
  return text.replace(DASHES, " ");
}

/** The keys of the words of a text, in order: split on white space and dashes, no-words dropped. */
export function wordKeys(text: string): string[] {
  return splitHyphens(text)
    .split(/\s+/)
    .map(wordKey)
    .filter(Boolean);
}

/**
 * The key of a token that has to stay one unit: one word of a composition or an alignment, which
 * a comparer pairs one to one. Its words' keys, run together (`well-known` → `wellknown`), so it
 * is equal to another token's exactly when their words are.
 */
export function tokenKey(token: string): string {
  return wordKeys(token).join("");
}
