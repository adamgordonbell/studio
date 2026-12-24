// A recording's matte, as evaluate() reads it: which frame of which matte file belongs to a time of the recording.
// src/tools/matte.ts makes it (src/tools/helpers/person-matte.swift: Apple Vision person segmentation, grey H.264);
// docs/layers.md has the design. Pure: no files, so the bundle can use it too.
//
// The matte files hold only the stretches that were analysed, frame after frame at a nominal 30 fps. The index ties
// each matte frame to the recording's own timestamp, so the matte follows the picture by time, whatever the two
// files' frame rates and whatever was cut.

/** The mattes Studio can make (`behind=person`). `mic` and others (SAM 3 from a text prompt) would be more names. */
export const MATTE_NAMES: readonly string[] = ["person"];

/** One matte file: frame i is at i / rate s of the file and shows the recording at t[i] ms (its own timestamps). */
export interface MatteChunk {
  /** the file, beside the index (a name, not a path) */
  file: string;
  rate: number;
  t: number[];
  /** the noise check it passed (src/tools/matte-check.ts MATTE_CHECK); without it, it is checked before use */
  checked?: string;
}

export interface MatteIndex {
  version: 1;
  /** what made it: a new analyser version is a new matte (src/tools/matte.ts matteAnalyser) */
  analyser: string;
  /** Vision's quality level ("fast", "balanced", "accurate"): one index per level, beside each other */
  quality?: string;
  /** the recording and the file the matte was measured on (its proxy, same timestamps), as public paths: what a
   *  final render reads to make the matte again at another quality */
  src?: string;
  readFrom?: string;
  /** what it cuts out: "person" (later "mic" and others, from a text prompt) */
  name: string;
  /** the recording, by name, and its picture hash (src/lib/cache.ts pictureHash): the matte's key */
  video: string;
  hash: string;
  /** the matte files' size; a crop in the recording's pixels scales by size / the recording's size */
  size: [number, number];
  /** stretches of the recording that were analysed, ms, sorted and disjoint */
  ranges: [number, number][];
  chunks: MatteChunk[];
}

/** As evaluate.ts FRAME_PICK_LEAD_MS: the frame on screen is the last one at or before the time a ms later. */
const LEAD_MS = 1.0;
/** A matte frame further than this from the time asked is another frame's: none (outside what was analysed). */
const MAX_GAP_MS = 100;

interface Flat {
  t: number;
  chunk: number;
  i: number;
}
const flat = new WeakMap<MatteIndex, Flat[]>();

function framesOf(index: MatteIndex): Flat[] {
  let f = flat.get(index);
  if (!f) {
    f = index.chunks.flatMap((c, chunk) => c.t.map((t, i) => ({ t, chunk, i })));
    // a later chunk re-analysing a time wins (sort is stable)
    f.sort((a, b) => a.t - b.t);
    flat.set(index, f);
  }
  return f;
}

/** The matte frame on screen at `tMs` of the recording: its file and a time inside it (the middle of the frame, so
 *  any decoder's frame pick lands on it), or undefined outside what was analysed. */
export function matteFrameAt(index: MatteIndex, tMs: number): { file: string; timeMs: number } | undefined {
  const s = framesOf(index);
  const at = tMs + LEAD_MS;
  if (!s.length || s[0].t > at) return undefined;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid].t <= at) lo = mid;
    else hi = mid - 1;
  }
  // the last of equal times (a re-analysed frame) is the newest chunk's
  while (lo + 1 < s.length && s[lo + 1].t === s[lo].t) lo++;
  if (at - s[lo].t > MAX_GAP_MS) return undefined;
  const c = index.chunks[s[lo].chunk];
  return { file: c.file, timeMs: Math.round(((s[lo].i + 0.5) / c.rate) * 1e6) / 1e3 };
}
