/**
 * start-edge.ts — where a clip that starts at a cut starts: `START_STAGES`, in order.
 *
 * In: the clip's first word and the recording's sound around it. Out: the edge. The mirror of
 * end-edge.ts without the carries: the clip before took the pause.
 */

import { snapStartPost } from "../snap-boundaries.js";
import { loudDb, meanDb } from "../energy-db.js";
import { NOTCH_EDGE_WIN, clearsNotch, gateOn } from "../notch-gate.js";
import type { StartWord } from "./build-clip.js";
import {
  EDGE_MIN_MOVE, effReach, keptTrack, levelsOf, MAX_EXPAND, maxWinDb, nearestTile, onsetWithin,
  quietBefore, SAME_TIME, SEL_INT, TEXT_SLACK,
  type Edge, type EdgeState, type Stage,
} from "./edge-sound.js";

type StartEdge = Edge<StartWord>;

/** dB — a start moves in only past sound this much quieter than the word it starts. */
const START_NOISE_GAP_DB = 10;
/** s — a start moved in to a word keeps this much before the alignment's onset. */
const START_PREROLL = 0.05;
/** s — how far before that pre-roll a quieter landing spot is looked for. */
const START_DIP_REACH = 0.15;
/** s — a kept-speaker noise tile ending this close before the start counts as noise at the start. */
const START_NOISE_TOUCH = 0.05;

/** The start of the word's tile; with no tile, of the word on its own track; with no track, on the mix. */
function word(s: EdgeState, { word: w, own, sound }: StartEdge): EdgeState {
  const tile = nearestTile(own?.words, w.onset);
  if (tile) return { ...s, at: tile.s, by: { kind: "tile", tile } };
  const track = keptTrack(own?.level, levelsOf(sound), w.onset, w.onset + SEL_INT);
  if (track) return { ...s, at: snapStartPost(track, w.onset), by: { kind: "track" } };
  const at = sound.mix && quietBefore(sound.mix, w.onset, Math.max(0, w.onset - MAX_EXPAND));
  return at == null ? s : { ...s, at, by: { kind: "mix" } };
}

/** Never before the end of the recording's word before it: that word would play (the "games" edge
 *  echo), after a tile picked wrong or a level walk gone too far. */
function guard(s: EdgeState, { word: w }: StartEdge): EdgeState {
  return w.prevEnd != null && w.prevEnd <= w.onset + SAME_TIME && s.at < w.prevEnd ? { ...s, at: w.prevEnd } : s;
}

/** While the start is loud on the kept track, step in to the nearest quiet point before the word
 *  (end-edge.ts `retreat`, mirrored). */
function retreat(s: EdgeState, { word: w, own }: StartEdge): EdgeState {
  const level = own?.level;
  if (!level || meanDb(level, s.at, s.at + NOTCH_EDGE_WIN) <= loudDb(level)) return s;
  // the kept word starts where its tile does when that is from here on, else where the transcript has it
  const tileStart = s.by.kind === "tile" && s.by.tile.s >= s.at - 1e-6 ? s.by.tile.s : Infinity;
  const hi = Math.min(tileStart, w.onset);
  for (let t = s.at + 0.01; t <= hi + 1e-6; t += 0.01) {
    if (meanDb(level, t, t + NOTCH_EDGE_WIN) <= loudDb(level)) return { ...s, at: t };
  }
  return s;
}

/** Still loud on the kept track: back to the nearest breath within reach (end-edge.ts `slide`,
 *  mirrored). Not before the previous word's end, nor over the start of another speaker's word. */
function slide(s: EdgeState, { word: w, own, others, refine: given }: StartEdge): EdgeState {
  const level = own?.level;
  if (!given || !level) return s;
  const refine = gateOn(level, given);
  const edgeDb = meanDb(level, s.at, s.at + NOTCH_EDGE_WIN);
  if (edgeDb <= refine.loudDb) return s;
  const lo = s.at - effReach(edgeDb, refine);
  let to = s.at - 0.01;
  while (to >= lo && !clearsNotch(edgeDb, meanDb(level, to, to + NOTCH_EDGE_WIN), refine)) to -= 0.01;
  if (to < lo || (w.prevEnd != null && to < w.prevEnd - 1e-6) || onsetWithin(others, to, s.at)) return s;
  return { ...s, at: to, slid: { from: s.at, to } };
}

/**
 * The word's tile can start on the noise before it ("And" started on 0.3 s of breath). When everything
 * from the edge to the word is at least START_NOISE_GAP_DB quieter than the word (a breath, a click,
 * room noise: not its own soft onset), and a quiet dip is within START_DIP_REACH before the onset's
 * pre-roll, the start goes to that dip. No dip, no move: a cut that still lands in sound is no better.
 * With tiles the stretch must hold one of the kept speaker's noise tiles and no other word of theirs
 * (the transcript's onset could have drifted onto the word before); without, the level decides.
 */
function atWord(s: EdgeState, { word: w, own, sound }: StartEdge): EdgeState {
  const level = own?.level;
  const hi = w.onset - START_PREROLL;
  if (!level || hi < s.at + EDGE_MIN_MOVE) return s;
  const wordDb = maxWinDb(level, w.onset, w.onset + 0.15);
  if (wordDb <= loudDb(level)) return s; // a quiet word: its onset can't be told from noise
  if (maxWinDb(level, s.at, hi) > wordDb - START_NOISE_GAP_DB) return s; // something word-loud before the onset
  if ([...sound.voices.values()].some((v) => v.words)) {
    const tile = s.by.kind === "tile" ? s.by.tile : undefined;
    if (own.words?.some((t) => t !== tile && t.s < hi && t.e > s.at + 1e-6)) return s;
    // noise in the stretch, or ending right at the start (the tile edge the start sits on)
    if (!own.noise?.some((n) => n.e > s.at - START_NOISE_TOUCH && n.s < hi)) return s;
  }
  for (let t = hi; t >= Math.max(s.at, hi - START_DIP_REACH) - 1e-9; t -= 0.01) {
    if (meanDb(level, t, t + NOTCH_EDGE_WIN) <= loudDb(level)) return t > s.at + EDGE_MIN_MOVE ? { at: t, by: s.by } : s;
  }
  return s;
}

/** Not past the word's middle in the transcript, wherever its sound is: a clip's text is the words whose
 *  middle it plays, so the word would be heard and the composition would not say it. */
function saysWord(s: EdgeState, { word: w }: StartEdge): EdgeState {
  const middle = (w.onset + w.end) / 2;
  return s.at > middle - TEXT_SLACK ? { ...s, at: middle - TEXT_SLACK } : s;
}

/** The stages of a start, in order; each reads the edge the ones before it left. */
export const START_STAGES = [
  // The kept word's own start. First: every later stage moves from it.
  { name: "word", place: word },
  // In to the end of the word before. Before `slide`, which starts from the edge that will be heard.
  { name: "guard", place: guard },
  // Off the last frames of that word. After `guard`, whose bound is what is loud; before `slide`, so an
  // edge with quiet just ahead of it does not go back.
  { name: "retreat", place: retreat },
  // Back to a breath, when that left it loud. After `guard`, and keeps the word before out itself.
  { name: "slide", place: slide },
  // In to the word, off noise before it. After `slide`, and unlike `next-sound` at an end it also undoes a slide:
  // the breath a start slid back to can be that noise.
  { name: "at-word", place: atWord },
  // Back to have the word in the clip's text. After every stage that goes in.
  { name: "says-word", place: saysWord },
] as const satisfies readonly Stage<StartWord>[];
