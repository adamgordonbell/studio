/**
 * end-edge.ts — where a clip that ends in a cut ends: `END_STAGES`, in order.
 *
 * In: the clip's last word and the recording's sound around it. Out: the edge. An end lands in
 * silence and takes the pause after the word with it, up to the next speech, so that `edit silence`
 * can trim every gap to one cadence. No stage plays another word: each stops at the next voice.
 */

import { snapEndPost } from "../snap-boundaries.js";
import { loudDb, meanDb, quietDb } from "../energy-db.js";
import { NOTCH_EDGE_WIN, clearsNotch, gateOn } from "../notch-gate.js";
import type { EndWord } from "./build-clip.js";
import {
  dipAfter, EDGE_MIN_MOVE, effReach, firstAfter, keptTrack, levelsOf, MAX_EXPAND, maxWinDb,
  nearestTile, nextSpeechOnset, onsetWithin, quietAfter, SEL_INT, silentUntil, SAME_TIME, TEXT_SLACK,
  type Edge, type EdgeState, type Stage,
} from "./edge-sound.js";

type EndEdge = Edge<EndWord>;

/** s — the most of a pause an end carries. On a walk-and-talk the next word can be 20–40 s away (one
 *  video's intro carried 21 s of traffic into a clip), and `edit silence` only needs a pause to
 *  normalize, not the whole gap. */
const TRAIL_CARRY_MAX = 2.0;
/** s — the kept track must stay quiet this long after the word before an end may stop early:
 *  a real pause, not a stop consonant inside the word. */
const EDGE_PAUSE_S = 0.15;
/** s — an end that stops early keeps at least this much of the pause after the word. */
const EDGE_MIN_TAIL = 0.1;

/** The end of the word's tile; with no tile, of the word on its own track; with no track, on the mix. */
function word(s: EdgeState, { word: w, own, sound }: EndEdge): EdgeState {
  const tile = nearestTile(own?.words, w.end);
  if (tile) return { ...s, at: tile.e, by: { kind: "tile", tile } };
  const track = keptTrack(own?.level, levelsOf(sound), w.end - SEL_INT, w.end);
  if (track) return { ...s, at: snapEndPost(track, w.end), by: { kind: "track" } };
  const hi = w.end + MAX_EXPAND;
  const at = sound.mix && (quietAfter(sound.mix, w.end, hi) ?? dipAfter(sound.mix, w.end, hi));
  return at == null ? s : { ...s, at, by: { kind: "mix" } };
}

/**
 * Take in the silence and noise the tiles have after the word, so the pause travels INSIDE the clip
 * and `edit silence` decides its length. Bounded by the next onset of ANY OTHER voice (the word's
 * `tail` is deaf to them); a word of theirs already open across the edge does not stop it. Bounded by
 * the transcript's next word too, for one the tiler could not anchor.
 */
function pause(s: EdgeState, { word: w, others }: EndEdge): EdgeState {
  if (s.by.kind !== "tile") return s;
  const { tile } = s.by;
  let at = Math.max(s.at, Math.min(tile.tail ?? s.at, s.at + TRAIL_CARRY_MAX));
  const next = nextSpeechOnset(others, s.at);
  if (next != null && next < at) at = next;
  if (w.nextOnset != null && w.nextOnset > tile.e) at = Math.min(at, w.nextOnset);
  return { ...s, at };
}

/**
 * Carry on by LEVEL while every track is quiet, toward the next speech anyone's tiles have: over the
 * other speaker's decaying bleed, and not into a word the tiles missed. Capped from the word, not from
 * here, so this and `pause` share one budget: on a speech-only source (Adobe, background 0) the walk
 * never meets a loud frame, and once rode 21 s of digital silence.
 */
function trail(s: EdgeState, { word: w, sound }: EndEdge): EdgeState {
  if (s.by.kind !== "tile" && s.by.kind !== "track") return s;
  const levels = levelsOf(sound);
  const tracks = levels.length || !sound.mix ? levels : [sound.mix];
  const next = nextSpeechOnset(sound.voices.values(), s.at);
  if (!tracks.length || next == null) return s;
  return { ...s, at: silentUntil(tracks, s.at, Math.min(next, w.end + TRAIL_CARRY_MAX)) };
}

/** Never past the start of the recording's next word, whoever says it: that word would play (the
 *  "yeah" edge echo). Not when the transcript has it start inside the kept word. */
function guard(s: EdgeState, { word: w }: EndEdge): EdgeState {
  return w.nextOnset != null && w.nextOnset >= w.end - SAME_TIME && s.at > w.nextOnset ? { ...s, at: w.nextOnset } : s;
}

/**
 * A guarded edge can sit on the first frames of the next word: the guard's bound is the transcript's,
 * and where words run together it and the sound disagree by tens of milliseconds. While the edge is
 * loud on the kept track, step back to the nearest quiet point in the gap between the two words,
 * never into the kept one. (On one real two-speaker episode 35 of 372 ends were clamped this way.)
 * With no quiet there the edge stays, for the slide.
 */
function retreat(s: EdgeState, { word: w, own }: EndEdge): EdgeState {
  const level = own?.level;
  if (!level || meanDb(level, s.at - NOTCH_EDGE_WIN, s.at) <= loudDb(level)) return s;
  // the kept word ends where its tile does when that is by here, else where the transcript has it
  const tileEnd = s.by.kind === "tile" && s.by.tile.e <= s.at + 1e-6 ? s.by.tile.e : -Infinity;
  const lo = Math.max(tileEnd, w.end);
  for (let t = s.at - 0.01; t >= lo - 1e-6; t -= 0.01) {
    if (meanDb(level, t - NOTCH_EDGE_WIN, t) <= loudDb(level)) return { ...s, at: t };
  }
  return s;
}

/**
 * Still loud on the kept track: go on to the nearest breath within reach that clears the seam lint's
 * own flag — the nearest, not the deepest, which overshoots past words — measured over the window the
 * lint measures. Not past the next word, nor over the start of another speaker's.
 */
function slide(s: EdgeState, { word: w, own, others, refine: given }: EndEdge): EdgeState {
  const level = own?.level;
  if (!given || !level) return s;
  const refine = gateOn(level, given);
  const edgeDb = meanDb(level, s.at - NOTCH_EDGE_WIN, s.at);
  if (edgeDb <= refine.loudDb) return s; // already quiet: not a loud cut
  const hi = s.at + effReach(edgeDb, refine);
  let to = s.at + 0.01;
  while (to <= hi && !clearsNotch(edgeDb, meanDb(level, to - NOTCH_EDGE_WIN, to), refine)) to += 0.01;
  if (to > hi || (w.nextOnset != null && to > w.nextOnset + 1e-6) || onsetWithin(others, s.at, to)) return s;
  return { ...s, at: to, slid: { from: s.at, to } };
}

/** A slid edge is at a new pause: take that one in, as `trail` did the first. The floor is the slide's
 *  own (`--refine-loud`), which says what it slid out of. */
function refill(s: EdgeState, { sound, refine }: EndEdge): EdgeState {
  if (!s.slid || !refine) return s;
  const next = nextSpeechOnset(sound.voices.values(), s.at);
  if (next == null) return s;
  return { ...s, at: silentUntil(levelsOf(sound), s.at, Math.min(next, s.at + TRAIL_CARRY_MAX), (e) => gateOn(e, refine).loudDb) };
}

/**
 * The word's tile, and the carries after it, can run on past the word into a sound on another track
 * (the alignment stretched "…bed at 8:00" 0.85 s past the sound). Find where the kept track goes quiet
 * for EDGE_PAUSE_S from the kept word's start: the word is over. Then the first sound of ANYONE ELSE
 * before the edge: their level over `loudDb`, or the start of a word tile or of a noise tile you
 * can hear. The edge goes to just before it when the kept track is quiet all the way there. Nothing
 * changes when the stretch is clean, or the kept track sounds again first (the word may go on).
 * An edge the slide put at a breath stays there.
 */
function nextSound(s: EdgeState, { word: w, own, others }: EndEdge): EdgeState {
  const level = own?.level;
  if (s.slid || !level) return s;
  const end = s.at;
  const from = Math.max(s.by.kind === "tile" ? s.by.tile.s : -Infinity, w.onset);
  // q: the kept word is over
  let q: number | null = null;
  for (let t = from; t + EDGE_PAUSE_S <= end + 1e-9; t += 0.01) {
    if (maxWinDb(level, t, t + EDGE_PAUSE_S) <= quietDb(level)) {
      q = t;
      break;
    }
  }
  if (q == null) return s;
  // o: the first sound of anyone else in (q, end)
  let o = Infinity;
  for (const { level: other } of others) {
    if (!other) continue;
    for (let t = q; t < Math.min(o, end); t += 0.01) {
      if (meanDb(other, t, t + NOTCH_EDGE_WIN) > loudDb(other)) {
        o = t;
        break;
      }
    }
  }
  o = Math.min(o, nextSpeechOnset(others, q) ?? Infinity);
  for (const { noise = [], level: other } of others) {
    if (!other) continue;
    for (let i = firstAfter(noise, q); i < noise.length && noise[i].s < Math.min(o, end); i++) {
      if (maxWinDb(other, noise[i].s, noise[i].e) > quietDb(other)) o = noise[i].s;
    }
  }
  if (!(o < end) || o - q < EDGE_PAUSE_S) return s;
  if (maxWinDb(level, q, o) > quietDb(level)) return s; // the kept speaker sounds again before it
  const to = Math.max(q + EDGE_MIN_TAIL, o - NOTCH_EDGE_WIN);
  return to < end - EDGE_MIN_MOVE ? { ...s, at: to } : s;
}

/** Not before the word's middle in the transcript (start-edge.ts `saysWord`, mirrored). */
function saysWord(s: EdgeState, { word: w }: EndEdge): EdgeState {
  const middle = (w.onset + w.end) / 2;
  return s.at < middle + TEXT_SLACK ? { ...s, at: middle + TEXT_SLACK } : s;
}

/** The stages of an end, in order; each reads the edge the ones before it left. */
export const END_STAGES = [
  // The kept word's own end. First: every later stage moves from it.
  { name: "word", place: word },
  // Out through the pause, as far as the tiles have one. Before `trail`, which checks it by level.
  { name: "pause", place: pause },
  // On through the quiet, by level. Before `slide`: an end left in the middle of a pause can read as
  // loud, and the slide then took it on into words (12 of them, when tried on a real interview).
  { name: "trail", place: trail },
  // Back to the next word's start. After both carries, which can pass a word that has no tile.
  { name: "guard", place: guard },
  // Off the first frames of that word. After `guard`, which can put the edge on them; before `slide`,
  // so an edge with quiet just behind it does not go forward.
  { name: "retreat", place: retreat },
  // On to a breath, when all of that left it loud. After `guard`, because it mends the cut that will be
  // heard; it keeps the next word out itself. (Before the carries was tried: it missed the loud edges
  // they make, and they rode from the slid edge into words.)
  { name: "slide", place: slide },
  // Out through the pause at that breath. After `slide`, and only when it fired.
  { name: "refill", place: refill },
  // Back before another track's sound. After every carry, as any can run into one; only when no slide
  // fired, whose breath was chosen.
  { name: "next-sound", place: nextSound },
  // On to have the word in the clip's text. After every stage that goes back.
  { name: "says-word", place: saysWord },
] as const satisfies readonly Stage<EndWord>[];
