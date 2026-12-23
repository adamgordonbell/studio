/**
 * seams.ts — where two kept pieces of source meet in a composition, and how far the
 * source jumps there.
 *
 * A composition is a list of taus, each playing `audioSegment.offset..offset+duration`
 * of some media on the SOURCE clock (speed only changes how long that plays on the
 * composition clock: duration / speed). Walking the taus in timeline order, every place
 * where the next piece does not continue exactly where the previous one ended is a
 * seam. Most are tiny (a removed pause); a few jump a long way (a different run of a
 * walk, a different part of the tape) and those are the ones that show in video.
 *
 * PURE. Comp times are the composition clock (cumulative rendered duration in timeline
 * order, the same clock `markers` and FST use); source times are the media's own clock.
 * The two never mix in one field.
 *
 * Pieces vs taus: Descript splits taus at paragraph breaks without cutting anything, so
 * consecutive taus of the same media whose source ranges abut (|gap| < CONTIGUOUS_MS)
 * are ONE piece here and produce no seam. Spacer taus (no mediaRefId) and text-only taus
 * are not pieces; they are skipped, and any composition time they occupy between two
 * pieces is reported on the seam as `silenceMs`. A struck tau (`isBlocked`, the app's Ignore)
 * is cut from playback and from the export, picture and all, so it is no piece and no silence:
 * the pieces either side of it meet. A clip at gain 0 is silent but its picture plays, so it
 * stays a piece.
 */

import type { ResolvedComposition, ResolvedProject, Tau } from "./types.js";
import { isActiveAudioTau, renderedDuration, type ActiveAudioTau } from "./coordinate-clock.js";
import { formatTime, formatTimeTenths, parseTime } from "./utils.js";

export type SeamKind = "spacer" | "skip" | "jump" | "source" | "insert";
export const SEAM_KINDS: readonly SeamKind[] = ["spacer", "skip", "jump", "source", "insert"];

/** Forward jumps under this are `spacer` (a removed pause). */
export const SPACER_MAX_MS = 2000;
/** Forward jumps up to and including this are `skip`; beyond is `jump`. */
export const SKIP_MAX_MS = 10000;
/** Source gaps smaller than this are the same piece, not a seam (matches extract-edits). */
export const CONTIGUOUS_MS = 1;
/** Words quoted either side of a seam. */
const WORDS_EACH_SIDE = 4;

export interface SeamMedia {
  /** mediaRefId the piece plays from */
  id: string;
  /** sequence name, track (file) name, or media name — whichever the ref resolves to */
  name: string;
  /** what the ref is: a sequence's combined ref, a track's source file, or loose media */
  role: "sequence" | "track" | "media";
}

export interface Seam {
  /** 0-based position among ALL the composition's seams (filters never renumber) */
  index: number;
  /** composition clock, ms — where the incoming piece starts playing */
  compMs: number;
  /** source clock, ms — where the outgoing piece stopped */
  fromSourceMs: number;
  /** source clock, ms — where the incoming piece starts */
  toSourceMs: number;
  /** toSourceMs − fromSourceMs; forward +, backward −. `null` when the two pieces play
   *  different media (kind `source` / `insert`) — a distance across files is meaningless. */
  jumpMs: number | null;
  kind: SeamKind;
  fromMedia: SeamMedia;
  toMedia: SeamMedia;
  /** composition-clock ms of spacer / text-only taus sitting between the two pieces */
  silenceMs: number;
  /** last words of the outgoing piece */
  wordsBefore: string;
  /** first words of the incoming piece */
  wordsAfter: string;
  /** 0..1 normalised frame difference across the seam in an export — only with --video */
  visual?: number | null;
}

// ─── classification ─────────────────────────────────────────────────────────

/**
 * Kind by source distance for two pieces of the SAME media. Boundaries: `spacer` is
 * strictly under 2 s, `skip` is 2 s up to and including 10 s, `jump` is anything longer
 * or any move backwards.
 */
export function classifyJump(jumpMs: number): Extract<SeamKind, "spacer" | "skip" | "jump"> {
  if (jumpMs < 0) return "jump";
  if (jumpMs < SPACER_MAX_MS) return "spacer";
  if (jumpMs <= SKIP_MAX_MS) return "skip";
  return "jump";
}

// ─── media naming ───────────────────────────────────────────────────────────

/** Every mediaRefId the project knows, with a human name and its role. */
export function mediaIndex(project: ResolvedProject): Map<string, SeamMedia> {
  const out = new Map<string, SeamMedia>();
  for (const seq of project.sequences) {
    out.set(seq.mediaRef.id, { id: seq.mediaRef.id, name: seq.transcript.name ?? "(sequence)", role: "sequence" });
  }
  for (const track of project.tracks) {
    if (out.has(track.mediaRef.id)) continue;
    out.set(track.mediaRef.id, {
      id: track.mediaRef.id,
      name: track.scene.name ?? track.mediaRef.name ?? "(track)",
      role: "track",
    });
  }
  for (const [id, ref] of project.mediaRefById) {
    if (out.has(id)) continue;
    out.set(id, { id, name: ref.displayName ?? ref.name ?? id.slice(0, 8), role: "media" });
  }
  return out;
}

function mediaFor(index: Map<string, SeamMedia>, id: string): SeamMedia {
  return index.get(id) ?? { id, name: id.slice(0, 8), role: "media" };
}

// ─── words ──────────────────────────────────────────────────────────────────

const words = (s: string): string[] => s.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
export const lastWords = (s: string, n = WORDS_EACH_SIDE): string => words(s).slice(-n).join(" ");
export const firstWords = (s: string, n = WORDS_EACH_SIDE): string => words(s).slice(0, n).join(" ");

// ─── extraction ─────────────────────────────────────────────────────────────

interface Piece {
  mediaId: string;
  /** source clock, seconds */
  startS: number;
  endS: number;
  /** composition clock, seconds, where this piece begins */
  compStartS: number;
  text: string;
}

/** A clip whose picture plays, whatever its gain. */
const isPiece = (t: Tau): t is ActiveAudioTau => isActiveAudioTau(t) && t.audioSegment.duration > 0;

/**
 * Every seam in a composition, in timeline order.
 *
 * `jumpMs` is measured on the source clock from offset/duration alone; speed does not
 * enter it (a sped tau covers the same source range, it just plays faster). Speed DOES
 * enter `compMs`, which is why the comp clock is accumulated as duration / speed.
 */
export function extractSeams(project: ResolvedProject, comp: ResolvedComposition): Seam[] {
  const index = mediaIndex(project);
  const seams: Seam[] = [];
  let prev: Piece | null = null;
  let compS = 0;
  let silenceS = 0; // comp time of non-piece taus since the last piece
  // The seam that opened the current piece — its wordsAfter is back-filled from the
  // first tau in the piece that carries any words (a piece can open on a kept pause).
  let open: Seam | null = null;

  for (const tau of comp.taus) {
    if (!isPiece(tau)) {
      if (!tau.isBlocked) silenceS += renderedDuration(tau.audioSegment);
      compS += renderedDuration(tau.audioSegment);
      continue;
    }
    const seg = tau.audioSegment;
    const startS = seg.offset;
    const endS = seg.offset + seg.duration;
    const text = tau.text?.string ?? "";

    if (prev) {
      const gapS = startS - prev.endS;
      const sameMedia = prev.mediaId === seg.mediaRefId;
      if (sameMedia && silenceS === 0 && Math.abs(gapS) * 1000 < CONTIGUOUS_MS) {
        // Same piece, split at a paragraph — extend it. Keep the last WORDS, not the
        // last tau's (possibly empty) text, so wordsBefore quotes what was said.
        prev.endS = endS;
        if (words(text).length > 0) prev.text = text;
        if (open && open.wordsAfter === "") open.wordsAfter = firstWords(text);
      } else {
        const to = mediaFor(index, seg.mediaRefId);
        const from = mediaFor(index, prev.mediaId);
        let kind: SeamKind;
        let jumpMs: number | null;
        if (to.role === "media") {
          kind = "insert";
          jumpMs = null;
        } else if (!sameMedia) {
          kind = "source";
          jumpMs = null;
        } else {
          jumpMs = Math.round(gapS * 1000);
          kind = classifyJump(jumpMs);
        }
        seams.push({
          index: seams.length,
          compMs: Math.round(compS * 1000),
          fromSourceMs: Math.round(prev.endS * 1000),
          toSourceMs: Math.round(startS * 1000),
          jumpMs,
          kind,
          fromMedia: from,
          toMedia: to,
          silenceMs: Math.round(silenceS * 1000),
          wordsBefore: lastWords(prev.text),
          wordsAfter: firstWords(text),
        });
        open = seams[seams.length - 1];
        prev = { mediaId: seg.mediaRefId, startS, endS, compStartS: compS, text };
      }
    } else {
      prev = { mediaId: seg.mediaRefId, startS, endS, compStartS: compS, text };
    }
    silenceS = 0;
    compS += renderedDuration(tau.audioSegment);
  }
  return seams;
}

// ─── filtering + summary ────────────────────────────────────────────────────

export interface SeamFilter {
  /** keep |jumpMs| >= minMs; cross-media seams (jumpMs null) always pass */
  minMs?: number;
  /** keep |jumpMs| <= maxMs; cross-media seams (jumpMs null) never pass */
  maxMs?: number;
  kinds?: SeamKind[];
  /** composition clock window, ms (inclusive) */
  fromMs?: number;
  toMs?: number;
}

export function filterSeams(seams: Seam[], f: SeamFilter): Seam[] {
  return seams.filter((s) => {
    const mag = s.jumpMs === null ? Infinity : Math.abs(s.jumpMs);
    if (f.minMs !== undefined && mag < f.minMs) return false;
    if (f.maxMs !== undefined && mag > f.maxMs) return false;
    if (f.kinds && !f.kinds.includes(s.kind)) return false;
    if (f.fromMs !== undefined && s.compMs < f.fromMs) return false;
    if (f.toMs !== undefined && s.compMs > f.toMs) return false;
    return true;
  });
}

export function countKinds(seams: Seam[]): Record<SeamKind, number> {
  const counts = { spacer: 0, skip: 0, jump: 0, source: 0, insert: 0 };
  for (const s of seams) counts[s.kind]++;
  return counts;
}

/** `7 seams: 1 spacer · 5 skip · 1 jump · 0 source · 0 insert` */
export function summaryLine(seams: Seam[]): string {
  const c = countKinds(seams);
  return `${seams.length} seam${seams.length === 1 ? "" : "s"}: ` + SEAM_KINDS.map((k) => `${c[k]} ${k}`).join(" · ");
}

// ─── duration parsing + formatting ──────────────────────────────────────────

/**
 * `2s` → 2000, `2` → 2000, `0.5` → 500, `500ms` → 500, `1:30` → 90000, `1:02:03.5` → 3723500.
 * A time as `parseTime` reads it, or a number with its unit. Throws on anything else.
 */
export function parseDurationMs(input: string): number {
  const [, n, unit] = /^(\d+(?:\.\d+)?)\s*(ms|s)$/.exec(input.trim().toLowerCase()) ?? [];
  if (unit) return Math.round(Number(n) * (unit === "s" ? 1000 : 1));
  try {
    return Math.round(parseTime(input) * 1000);
  } catch (e) {
    throw new Error(`Bad duration "${input}": use 2s, 2, 500ms, 1:30 or 1:02:03 (${(e as Error).message})`);
  }
}

/** Composition clock as m:ss.s — `65300` → `1:05.3`. */
export function fmtCompTime(ms: number): string {
  return formatTimeTenths(ms / 1000);
}

/** Source clock as m:ss.s — same shape as comp time, kept separate so the clocks read alike but never share a helper's assumptions. */
export const fmtSourceTime = fmtCompTime;

/** Signed jump: `+1.3s`, `−45.2s`, and `+1:23` once past a minute. `null` → `×` (cross-media). */
export function fmtJump(jumpMs: number | null): string {
  if (jumpMs === null) return "×";
  const sign = jumpMs < 0 ? "−" : "+";
  const abs = Math.abs(jumpMs);
  if (abs < 60000) return `${sign}${(abs / 1000).toFixed(1)}s`;
  return `${sign}${formatTime(Math.round(abs / 1000))}`;
}
