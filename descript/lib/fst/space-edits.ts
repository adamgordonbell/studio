/**
 * space-edits.ts — the two edits that make room in a composition: the space where two clips meet
 * (put in, made another length, taken out), and one clip split in two.
 *
 *   in      a composition, a clip of it by id, and a length or a place in the recording
 *   out     the Edit[], or a refusal
 *   owns    which space is meant, and where a clip may be split
 *   not     how long a space may be and which joins take one (lib/comp-pause.ts), undo (action-log.ts)
 *
 * A space is a clip with a length and no recording (lib/spacer.ts). Runs in the editor's page and on
 * its server, which must make the same document of it.
 */
import { joinBeside, pauseEdits, spaceLength, wordInside, wordsOfRef } from "../comp-pause.js";
import { clipName } from "../clip-name.js";
import { plus, type PlayDur, type RefT } from "../clock-types.js";
import { pieceOf } from "../clip-piece.js";
import { requireComposition } from "../pick-comp.js";
import { Refused } from "../refused.js";
import { spacerSpec } from "../spacer.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject, Tau } from "../types.js";
import { playsSped } from "./sped-clips.js";

export interface SpaceSpec {
  op: "space";
  /** Composition NAME. */
  comp: string;
  /** The space there is, by its clip's id; or, where there is none, the clip after the join. */
  at: { gap: string } | { before: string };
  /** how long it is to be; 0 takes it out */
  seconds: PlayDur;
}

export interface SplitSpec {
  op: "split";
  comp: string;
  tauId: string;
  /** Where, on the clip's own ref clock. */
  toSrcTime: RefT;
  /** space put between the two halves */
  space?: PlayDur;
}

const clipOf = (project: ResolvedProject, comp: string, tauId: string): Tau => {
  const tau = requireComposition(project.compositions, comp).taus.find((t) => t.id === tauId);
  if (!tau) throw new Refused(`clip ${clipName(tauId)} is no longer in "${comp}"`);
  return tau;
};

export function buildSpaceEdits(project: ResolvedProject, { comp, at, seconds }: SpaceSpec, most?: PlayDur): Edit[] {
  if ("before" in at) {
    const length = spaceLength(seconds, 0, most);
    if (length === 0) throw new Refused("a space needs a length");
    const rc = requireComposition(project.compositions, comp);
    return pauseEdits(rc, joinBeside(project, rc, clipOf(project, comp, at.before), "before"), length);
  }
  const gap = clipOf(project, comp, at.gap), a = gap.audioSegment;
  if (!a || a.mediaRefId) throw new Refused(`clip ${clipName(gap.id)} plays a recording: it is no space`);
  const now = a.duration / (a.speed ?? 1), length = spaceLength(seconds, now, most);
  return spaceOfLength(gap, length);
}

/** A space with another length, whatever length: the clip that is there and all the app keeps on it. 0 takes it out. */
export function spaceOfLength(gap: Tau, seconds: PlayDur): Edit[] {
  const a = gap.audioSegment;
  if (!a || seconds === 0) return [{ type: "replaceTau", tauId: gap.id, newTaus: [] }];
  const { text, ...clip } = structuredClone(gap);
  const blank = text.string.trim() === "" ? { blank: text.string } : {};
  return [{ type: "replaceTau", tauId: gap.id, newTaus: [{ offset: a.offset, duration: seconds * (a.speed ?? 1), text: text.string, clip: { ...clip, attributes: text.attributes ?? [], ...blank } }] }];
}

/** s — a split leaves at least this of the clip on each side: less is a click, not a clip. */
export const SPLIT_LEAST_S = 0.05;

export function buildSplitEdits(project: ResolvedProject, { comp, tauId, toSrcTime: at, space = 0 }: SplitSpec, most?: PlayDur): Edit[] {
  const tau = clipOf(project, comp, tauId), a = tau.audioSegment;
  if (!a?.mediaRefId) throw new Refused(`clip ${clipName(tauId)} plays no recording: there is nothing to split`);
  if (playsSped(a)) throw new Refused(`clip ${clipName(tauId)} plays at another speed: split it in Descript`);
  const end = plus(a.offset, a.duration);
  if (at - a.offset < SPLIT_LEAST_S - 1e-6 || end - at < SPLIT_LEAST_S - 1e-6) throw new Refused(`that is not inside clip ${clipName(tauId)}`);
  const word = wordInside(project, a.mediaRefId, at);
  if (word !== undefined) throw new Refused(`that is inside the word "${word}"`);
  const between = spaceLength(space, 0, most);
  return [{ type: "replaceTau", tauId, newTaus: [
    pieceOf(a, a.offset, at - a.offset, tau),
    ...(between > 0 ? [spacerSpec(between)] : []),
    pieceOf(a, at, end - at, tau),
  ] }];
}

/** s — how far from the pointer a split may land. Further away is another place than the one pointed at. */
export const SPLIT_REACH_S = 1.5;
/** s — in a longer quiet than twice this, the split keeps this far off the words beside it. */
const WORD_PAD_S = 0.03;

/**
 * Where a split asked for at `near` goes: the nearest place where nobody is in a word, on the clip's own ref
 * clock, or why there is none. In a quiet it is right under the pointer; in a word it is at the nearer end of
 * it, or of the words that run over each other there.
 */
export function splitSpot(project: ResolvedProject, comp: string, tauId: string, near: RefT): RefT | { why: string } {
  const a = clipOf(project, comp, tauId).audioSegment;
  if (!a?.mediaRefId) return { why: "nothing is played here" };
  const lo = plus(a.offset, SPLIT_LEAST_S), hi = plus(a.offset, a.duration - SPLIT_LEAST_S);
  if (hi < lo) return { why: "this clip is too short to split" };
  // the quiets between the words, a word's end on the start of the next one being a quiet of no length
  let best: RefT | undefined, from: RefT = plus(a.offset, -1);
  const quiet = (s: RefT, e: RefT) => {
    const pad = Math.min(WORD_PAD_S, (e - s) / 2), l = Math.max(s + pad, lo), h = Math.min(e - pad, hi);
    if (h < l) return;
    const at = plus(near, Math.min(h, Math.max(l, near)) - near);
    if (best === undefined || Math.abs(at - near) < Math.abs(best - near)) best = at;
  };
  for (const w of [...wordsOfRef(project, a.mediaRefId)].sort((x, y) => x.startTime - y.startTime)) {
    if (w.endTime <= from) continue;
    if (w.startTime >= from) quiet(from, w.startTime);
    if (w.startTime > hi) { from = plus(w.startTime, 1e9); break; }
    from = w.endTime;
  }
  quiet(from, plus(a.offset, a.duration + 1));
  if (best === undefined || Math.abs(best - near) > SPLIT_REACH_S) return { why: "no gap between words near here" };
  return best;
}
