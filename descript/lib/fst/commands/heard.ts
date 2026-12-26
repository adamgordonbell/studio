/**
 * commands/heard.ts — what a listener hears of a document, and where two documents part.
 *
 *   in      a resolved project
 *   out     for each composition and each track, the pieces of recordings that play, each at its time; and
 *           the first place where two of these are not the same
 *   owns    what counts as the same: clips split in another way, and other ids, are no difference
 *   not     anything of how an edit is made or found again: it is what those are checked by, so it reads
 *           nothing but the document
 */
import { type ResolvedProject, type Tau } from "../../types.js";
import { wordKeys } from "../../word-key.js";

/** A piece of a recording, where it plays. */
export interface Piece { rec: string; at: number; from: number; to: number; speed: number }
/** Each composition's and each track's pieces, by its id. */
export type Heard = Map<string, Piece[]>;
/** s — two times this near are one */
export const NEAR = 1e-4;

/** The clips that play in a list, each with its start. */
export function playing(taus: readonly Tau[], struckTakesTime: boolean): Piece[] {
  let at = 0;
  return taus.flatMap(({ audioSegment: a, isBlocked }) => {
    const start = at, speed = a?.speed || 1;
    if (!isBlocked || struckTakesTime) at += (a?.duration ?? 0) / speed;
    return a?.mediaRefId && !isBlocked && (a.gain ?? 1) > 0 ? [{ rec: a.mediaRefId, at: start, from: a.offset, to: a.offset + a.duration, speed }] : [];
  });
}
/** Pieces that go on one from the other are one, however the clips are split. */
export function whole(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const p of [...pieces].sort((a, b) => (a.rec < b.rec ? -1 : a.rec > b.rec ? 1 : a.at - b.at))) {
    if (p.to - p.from < NEAR) continue;
    const l = out.at(-1);
    if (l && l.rec === p.rec && l.speed === p.speed && Math.abs(l.to - p.from) < NEAR && Math.abs(l.at + (l.to - l.from) / l.speed - p.at) < NEAR) l.to = p.to;
    else out.push({ ...p });
  }
  return out;
}
export function heardIn(p: ResolvedProject): Heard {
  const out: Heard = new Map();
  const tracks = new Map((p.doc.sequenceScenes ?? []).map((s) => [s.id, playing(s.timeline.superTau.taus, true)]));
  for (const [id, pieces] of tracks) out.set(`track ${id}`, whole(pieces));
  const scenesOf = new Map(p.doc.mediaLibrary.mediaRefs.flatMap((r) => (r.audio?.trackSceneIds ? [[r.id, r.audio.trackSceneIds] as const] : [])));
  for (const c of p.doc.compositions) {
    const pieces = playing(c.timeline.superTau.taus, false).flatMap((o): Piece[] => {
      const scenes = scenesOf.get(o.rec);
      return !scenes ? [o] : scenes.flatMap((id) => (tracks.get(id) ?? []).flatMap((i): Piece[] => {
        const a = Math.max(o.from, i.at), b = Math.min(o.to, i.at + (i.to - i.from) / i.speed);
        return b <= a ? [] : [{ rec: i.rec, at: o.at + (a - o.from) / o.speed, from: i.from + (a - i.at) * i.speed, to: i.from + (b - i.at) * i.speed, speed: o.speed * i.speed }];
      }));
    });
    out.set(`comp ${c.id}`, whole(pieces));
  }
  return out;
}
/** Where two hearings part; null when a listener could not tell. */
export function heardApart(a: Heard, b: Heard): string | null {
  for (const [id, x] of a) {
    const y = b.get(id) ?? [];
    const said = (p: Piece | undefined) => (p ? `${p.rec} ${p.from.toFixed(4)}-${p.to.toFixed(4)} at ${p.at.toFixed(4)}` : "nothing");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const [p, q] = [x[i], y[i]];
      if (!p || !q || p.rec !== q.rec || p.speed !== q.speed || [p.at - q.at, p.from - q.from, p.to - q.to].some((d) => Math.abs(d) > NEAR)) return `${id}: ${said(p)} / ${said(q)}`;
    }
  }
  return null;
}

/** The words each composition's clips say, in order. */
const saidIn = (p: ResolvedProject): Map<string, string[]> =>
  new Map(p.doc.compositions.map((c) => [c.id, c.timeline.superTau.taus.flatMap((t) => (t.isBlocked ? [] : wordKeys(t.text.string)))]));

/** Where the words of two documents part; null when they say the same. */
export function saidApart(a: ResolvedProject, b: ResolvedProject): string | null {
  const said = saidIn(b);
  for (const [id, x] of saidIn(a)) {
    const y = said.get(id) ?? [];
    const at = x.findIndex((w, i) => w !== y[i]), first = at < 0 ? x.length : at;
    if (at >= 0 || y.length > x.length) return `comp ${id}, word ${first + 1}: "${x.slice(first, first + 5).join(" ")}" / "${y.slice(first, first + 5).join(" ")}"`;
  }
  return null;
}
