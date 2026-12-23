/**
 * The laws of the roll-up (docs/text-and-rollup-laws.md): what one edit of a track may do to the
 * sequence's text. Each is held over made-up conversations with a lot of crosstalk, for every kind
 * of track edit there is.
 */
import { describe, expect, it } from "vitest";
import { mergeFaults } from "../lib/lint/rules/seq-stored-vs-rebuilt.js";
import { spliceRebuild, trackWordsInSeqTime } from "../lib/store/partial-rebuild.js";
import { storedWordKey } from "../lib/store/stored-word.js";
import { asSeqWords, type SeqWord } from "../lib/text-layer.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { wordsToAlignment } from "../lib/text/resolve-formatted-words.js";
import type { TrackReads } from "../lib/store/track-reads.js";
import { clipOf, numbers, oneOf, replaceSpan, rolled, silence, speaker, tracksOf, type Next, type Speaker } from "./conversation.js";

const LENGTH = 12;
const CONVERSATIONS = 18;

const reads = (speakers: Speaker[]): TrackReads[] => tracksOf(speakers).map((t, i) => ({ ...t, sceneId: `track-${i}` }));
/** The rebuild after an edit, on a sequence whose stored words are `stored`. */
const rebuilt = (before: Speaker[], after: Speaker[], stored: SeqWord[] = rolled(before)): SeqWord[] =>
  spliceRebuild({ stored, tracks: trackWordsInSeqTime(reads(before)), rollUp: () => rolled(before) }, rolled(after), trackWordsInSeqTime(reads(after)));
/** Words, spelling, separators and places: all the document keeps. */
const written = (words: SeqWord[]) => words.map((w) => `${w.speaker?.speakerId} ${storedWordKey(w)} ${w.formatted}${JSON.stringify(w.trailing)}`);

/** Every kind of edit of a track, on a word or a pause of the first speaker. */
const EDITS: Record<string, (next: Next, all: Speaker[]) => Speaker[]> = {
  "a word silenced": (next, [a, ...rest]) => {
    const w = oneOf(next, a.said);
    return [replaceSpan(a, w.start, w.end, [silence(w.end - w.start)]), ...rest];
  },
  "a pause silenced": (next, [a, ...rest]) => {
    const i = Math.floor(next() * (a.said.length - 1)), from = a.said[i].end, to = a.said[i + 1].start;
    return [to - from < 0.01 ? a : replaceSpan(a, from, to, [silence(to - from)]), ...rest];
  },
  "a word turned down": (next, [a, ...rest]) => {
    const w = oneOf(next, a.said);
    return [replaceSpan(a, w.start, w.end, [clipOf(a, w.start, w.end, { gain: 0.1 })]), ...rest];
  },
  "a word cut out of one track": (next, [a, ...rest]) => {
    const w = oneOf(next, a.said);
    return [replaceSpan(a, w.start, w.end, []), ...rest];
  },
  "a word spelt and spaced anew": (next, [a, ...rest]) => {
    const w = oneOf(next, a.said);
    const said = a.said.map((x) => (x === w ? { ...x, text: `${x.word}!${/\n/.test(x.text) ? " " : "\n"}` } : x));
    const now = { ...a, said };
    return [{ ...now, taus: [clipOf(now, 0, LENGTH)] }, ...rest];
  },
  "a gap put into every track": (next, all) => {
    const w = oneOf(next, all[0].said);
    const clear = all.every((s) => s.said.every((x) => x.end <= w.end || x.start >= w.end));
    return clear ? all.map((s) => replaceSpan(s, w.end, w.end, [silence(1.5)])) : all;
  },
};

interface Case { seed: number; before: Speaker[]; after: Speaker[] }
function cases(edit: string): Case[] {
  return Array.from({ length: CONVERSATIONS }, (_, seed) => {
    const next = numbers(seed);
    const before = ["a", "b", "c"].slice(0, seed % 4 === 0 ? 3 : 2).map((name) => speaker(next, name, LENGTH));
    return { seed, before, after: EDITS[edit](next, before) };
  });
}

describe.each(Object.keys(EDITS))("%s", (edit) => {
  const all = cases(edit);

  it("a text that is our merge is our merge again after the edit, and after its undo", () => {
    for (const { seed, before, after } of all) {
      const now = rebuilt(before, after);
      expect({ seed, text: written(now) }).toEqual({ seed, text: written(rolled(after)) });
      expect({ seed, text: written(rebuilt(after, before, now)) }).toEqual({ seed, text: written(rolled(before)) });
    }
  });

  it("a text by another rule keeps its own separators wherever its words stay side by side", () => {
    for (const { seed, before, after } of all) {
      const stored = asSeqWords(rolled(before).map((w, i, ws) => ({ ...w, trailing: i === ws.length - 1 ? "" : i % 3 === 0 ? " \n" : "  " })));
      const own = new Map(stored.map((w, i) => [`${storedWordKey(w)}>${stored[i + 1] ? storedWordKey(stored[i + 1]) : ""}`, w]));
      const now = rebuilt(before, after, stored);
      for (const [i, w] of now.entries()) {
        const was = own.get(`${storedWordKey(w)}>${now[i + 1] ? storedWordKey(now[i + 1]) : ""}`);
        if (was && was.formatted === w.formatted) expect({ seed, word: w.bare, sep: w.trailing }).toEqual({ seed, word: w.bare, sep: was.trailing });
      }
      const alone = now.filter((w, i) => i < now.length - 1 && w.trailing === "");
      expect({ seed, alone }).toEqual({ seed, alone: [] }); // no two words run together
    }
  });

  it("the result is a valid merge of the tracks, by the check a stored text is judged by", () => {
    for (const { seed, after, before } of all) {
      const now = rebuilt(before, after);
      expect({ seed, faults: mergeFaults(trackWordsInSeqTime(reads(after)), wordsToAlignment(now), () => rolled(after)) }).toEqual({ seed, faults: null });
    }
  });
});

describe("how far an edit reaches", () => {
  // the walk looks 1 s past the word it is at, and 0.5 s past the end of the one it finds there
  const AHEAD = 1 + 0.5 + 0.1;

  it("back: no word that ends more than that, and a word's length, before it changes", () => {
    for (const { seed, before, after } of cases("a word silenced")) {
      const [a] = before, at = a.said.find((w) => after[0].taus.every((t) => !t.audioSegment?.mediaRefId || !(t.audioSegment.offset <= w.start && t.audioSegment.offset + t.audioSegment.duration >= w.end)))!;
      const longest = Math.max(...before.flatMap((s) => s.said.map((w) => w.end - w.start)));
      const early = (words: SeqWord[]) => written(words.slice(0, -1).filter((w) => w.endTime < at.start - AHEAD - longest));
      expect({ seed, early: early(rolled(after)) }).toEqual({ seed, early: early(rolled(before)) });
    }
  });

  // One speaker's track: quiet but for `loud`.
  const said = (name: string, spans: [number, number][], level: number): Speaker => {
    const s: Speaker = { name, said: spans.map(([start, end], i) => ({ word: `${name}${i}`, text: `${name}${i} `, start, end })), level: new Array<number>(60).fill(level), taus: [] };
    return { ...s, taus: [clipOf(s, 0, 6)] };
  };

  // The smallest case the 0.5 s of padding missed: 112 has it at 4150.71 and 120 at 1091.
  it("forward: past any padding, to whoever has the floor once the word is gone", () => {
    const a = said("a", [[2.8, 3.2], [4.1, 4.5]], 2000), b = said("b", [[3.7, 3.9]], 100);
    const hushed = replaceSpan(a, 2.8, 3.2, [silence(3.2 - 2.8)]);
    const text = (words: SeqWord[]) => renderFormattedWords(words);
    // `a` pauses for less than a second and goes on, louder: the pause is a's, and b's "yeah" in it is left out
    expect(text(rolled([a, b]))).toBe("a0 a1");
    // with a's first word gone nobody has the floor, and b is heard: half a second after the silence ends
    expect(text(rolled([hushed, b]))).toBe("b0\na1");
    expect(text(rebuilt([a, b], [hushed, b]))).toBe("b0\na1");
  });
});
