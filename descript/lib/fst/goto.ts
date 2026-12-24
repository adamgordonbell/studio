/**
 * fst/goto.ts — a place in a composition for the open pages to go to.
 *
 *   in      a resolved project, a composition of it, and a time on its clock or on the sequence's
 *   out     the composition time, with the other places a sequence time plays at; or why there is none
 *   not     how a page goes there (client/main.ts `applyHash`), nor who is told (cli/fst/goto.ts)
 */
import { compLength, compSegs, seqToCompMapper, toOutput, toSource, trackSegs } from "../coordinate-clock.js";
import { type CompT, type SeqT } from "../clock-types.js";
import type { GotoResponse } from "./routes.js";
import type { ResolvedComposition, ResolvedProject, ResolvedSequence } from "../types.js";

/** The page's deep link to a place (the hash of its address). */
export const gotoHash = (at: { projectId: string; comp: string; t: number }): string =>
  `#project=${encodeURIComponent(at.projectId)}&comp=${encodeURIComponent(at.comp)}&t=${Number(at.t.toFixed(3))}`;

/** The sequences a composition plays, the one it plays most of first. A clip can cite a recording itself
 *  (duplicate-audio compositions): that is its track's sequence. */
export function sequencesPlayed(project: ResolvedProject, comp: ResolvedComposition): ResolvedSequence[] {
  const segs = compSegs(comp.taus);
  const played = (sq: ResolvedSequence): number => {
    const refs = new Set<string>([sq.mediaRef.id, ...sq.tracks.map((t) => t.mediaRef.id)]);
    return segs.reduce((sum, s) => (refs.has(s.refId) ? sum + (s.srcEnd - s.srcStart) : sum), 0);
  };
  return project.sequences.map((sq) => ({ sq, s: played(sq) })).filter(({ s }) => s > 0).sort((a, b) => b.s - a.s).map(({ sq }) => sq);
}

/** Where `comp` plays an instant of `sq`, in the order it is heard. */
function placesOf(comp: ResolvedComposition, sq: ResolvedSequence, at: SeqT): CompT[] {
  const segs = compSegs(comp.taus);
  const direct = sq.tracks.flatMap((t) => {
    const src = toSource(trackSegs(t.scene.timeline?.superTau?.taus ?? []), at);
    return src ? toOutput(segs, t.mediaRef.id, src.t) : [];
  });
  return [...toOutput(segs, sq.mediaRef.id, at), ...direct].sort((a, b) => a - b).filter((t, i, all) => i === 0 || t - all[i - 1] > 0.01);
}

export type Spot = { t: CompT; others: CompT[] };
/** `elsewhere`: the compositions that do play it, the fullest view of the sequence first. */
export type NoSpot = { t?: undefined; length: number; nearest?: CompT; elsewhere: ResolvedComposition[] };

/** The place a composition time or a sequence time is at in `comp`. */
export function spotIn(project: ResolvedProject, comp: ResolvedComposition, to: { t: CompT } | { seq: SeqT }): Spot | NoSpot {
  const length = compLength(comp.taus);
  if ("t" in to) return to.t >= 0 && to.t <= length + 0.01 ? { t: to.t, others: [] } : { length, elsewhere: [] };
  const sq = sequencesPlayed(project, comp).at(0);
  if (!sq) return { length, elsewhere: [] };
  const [t, ...others] = placesOf(comp, sq, to.seq);
  if (t !== undefined) return { t, others };
  const plays = (c: ResolvedComposition): number => compSegs(c.taus).reduce((sum, s) => (s.refId === sq.mediaRef.id ? sum + (s.srcEnd - s.srcStart) : sum), 0);
  return {
    length,
    nearest: seqToCompMapper(comp.taus, sq.mediaRef.id).toCompClamped(to.seq)?.compTime,
    elsewhere: project.compositions.filter((c) => c !== comp && placesOf(c, sq, to.seq).length > 0).sort((a, b) => plays(b) - plays(a)),
  };
}

const pages = (n: number): string => `${n} page${n === 1 ? "" : "s"}`;
/** How it went, in a few words. */
export const pagesSaid = ({ open, followed }: Pick<GotoResponse, "open" | "followed">): string =>
  open === 0 ? "0 pages open" : open === followed ? `${pages(followed)} followed` : `${pages(open)} open, ${followed} followed`;
