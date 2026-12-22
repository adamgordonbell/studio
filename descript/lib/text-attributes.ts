/**
 * text-attributes.ts — the highlights of a clip's text, carried onto a piece of the clip.
 *
 *   in      the clip's text with its attributes, and the piece's text
 *   out     the attributes of the piece, their ranges counted in its own text
 *   owns    which characters of the piece are still the clip's
 *   not     clips, times or recordings
 *
 * The Descript app's rule (docs/document-format.md, "Splitting and trimming a clip"): the words the
 * piece shares with an end of the clip are the clip's own, ranges and all. What lies between those
 * is written anew and has no attributes.
 */
import type { Tau, TextAttribute } from "./types.js";

type ClipText = Tau["text"];
/** One run of words that both texts have: its characters in the clip's text and in the piece's. */
interface Kept { from: number; to: number; at: number; words: { from: number; to: number; at: number; end: number }[] }

const words = (text: string) => [...text.matchAll(/\S+/g)].map((m) => ({ from: m.index, to: m.index + m[0].length, key: m[0].replace(/[^\p{L}\p{N}]/gu, "").toLowerCase() }));

/** The attributes `piece` keeps of `clip`, its words matched from the clip's `first` end, then from
 *  the other end among the words left. */
export function attributesOfPiece(clip: ClipText, piece: string, first: "start" | "end"): TextAttribute[] {
  if (clip.attributes.length === 0 || clip.string === piece) return clip.attributes.map(({ attribute, range }) => ({ attribute: { ...attribute }, range: { ...range } }));
  const old = words(clip.string), now = words(piece);
  const most = Math.min(old.length, now.length);
  let head = 0, tail = 0;
  const heads = () => { while (head + tail < most && old[head].key === now[head].key) head++; };
  const tails = () => { while (head + tail < most && old[old.length - 1 - tail].key === now[now.length - 1 - tail].key) tail++; };
  for (const match of first === "start" ? [heads, tails] : [tails, heads]) match();

  const run = (o: number, n: number, count: number): Kept[] => {
    if (count === 0) return [];
    const paired = Array.from({ length: count }, (_, i) => ({ from: old[o + i].from, to: old[o + i].to, at: now[n + i].from, end: now[n + i].to }));
    // up to the next word, so a highlighted space stays highlighted
    return [{ from: paired[0].from, to: old[o + count]?.from ?? clip.string.length, at: now[n + count]?.from ?? piece.length, words: paired }];
  };
  const runs = [...run(0, 0, head), ...run(old.length - tail, now.length - tail, tail)];

  return clip.attributes.flatMap(({ attribute, range }) => {
    const ranges: TextAttribute["range"][] = [];
    for (const r of runs) {
      const lo = Math.max(range.location, r.from), hi = Math.min(range.location + range.length, r.to);
      if (lo >= hi) continue;
      const from = placeIn(r, lo), to = placeIn(r, hi);
      const last = ranges.at(-1);
      if (last && last.location + last.length === from) last.length = to - last.location;
      else if (to > from) ranges.push({ location: from, length: to - from });
    }
    return ranges.map((r) => ({ attribute: { ...attribute }, range: r }));
  });
}

/** A place in the clip's text, in the piece's: as far into the same word, or past it. */
function placeIn(run: Kept, place: number): number {
  const i = run.words.filter((w) => w.from <= place).length - 1;
  const w = run.words[i];
  const next = run.words[i + 1]?.at ?? run.at;
  return place < w.to ? Math.min(w.at + place - w.from, w.end) : Math.min(w.end + place - w.to, next);
}
