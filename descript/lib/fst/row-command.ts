/**
 * row-command.ts — one action on one Problems row, as the write it makes.
 *
 * In: the row as `/lint` sent it, which action, the composition's clips as they are NOW, the
 * composition's name, and which surface asks (row-policy.ts). Out: the write and its whole body, what
 * the status line says, and what to look at once it lands; or a refusal that names why. A row's own
 * composition times are never sent: they were measured when the lint ran, so anything that needs a
 * place finds the clip by id in `clips`.
 *
 * The panel's buttons and keys, and `descript problems resolve` / `fix`, all come through here. It
 * must not know who asked beyond the policy, nor the store, the DOM or the server.
 */

import { spedClipOf, SPED_WHY, type ClipLike } from "./sped-clips.js";
import { fillerCutTarget } from "./cut-seam.js";
import { rowClipSpan, rowTrackSpan } from "./row-span.js";
import type { AbsorbOffer } from "./absorb.js";
import type { RawSpans } from "./finding-id.js";
import type { RowActionSpec } from "./row-offer.js";
import type { RowPolicy } from "./row-policy.js";
import { trackByName, type TrackTarget } from "../id-types.js";
import type { AbsorbBody, CutBody, DeleteRangeCompBody, IgnoreBody, MergeBody, RedactBody, SpreadBody, TrimBody, TrimSilenceBody } from "./routes.js";
import { runOf } from "../lint/finding-span.js";
import { CLOSE_SEAM_MAX_S, movedFrom, type MoveEdgeOffer, type SpreadOutOffer } from "../offer.js";
import { formatTimeHundredths } from "../utils.js";

type Edge = "start" | "end";

/** What a command reads off a row. The panel's LintRow and the command line's Row both fit. */
export interface CommandRow {
  rule: string;
  message?: string;
  text?: string;
  speaker?: string;
  otherTalking?: boolean;
  compTime?: number | null;
  compTimeEnd?: number | null;
  srcStart?: number | null;
  srcEnd?: number | null;
  spanClock?: string | null;
  seqStart?: number | null;
  seqEnd?: number | null;
  runStart?: number | null;
  runEnd?: number | null;
  raw?: RawSpans;
  savedS?: number;
  overlap?: number;
  gap?: number;
  tauId?: string;
  refId?: string;
  headTauId?: string;
  cutEdge?: Edge;
  seamEdge?: Edge;
  moveEdge?: MoveEdgeOffer;
  spreadOut?: SpreadOutOffer;
  absorb?: AbsorbOffer;
}

/** What to do once the write has landed. Every time here is a composition time. */
export type After =
  | { kind: "none" }
  /** arm this stretch to listen to: an edit that keeps the length leaves it where it was */
  | { kind: "listen"; c0: number; c1: number }
  /** arm the splice a cut left, found again in the edited clips by its place on the recording */
  | { kind: "splice"; s0: number; s1: number; sourceId?: string }
  /** arm this instant */
  | { kind: "reseat"; t: number }
  /** bring this instant into view */
  | { kind: "show"; t: number }
  /** put back the clip edges a spread left on the wrong audio (row-policy.ts afterSpread), then listen;
   *  `own` is the cut's own clip, for a spread made to clear a cut */
  | { kind: "follow-spread"; second: string; d: number; own: { tauId: string; edge: Edge } | null; listen: { c0: number; c1: number } | null };

/** The writes a row makes, each with the form of its body the row fills in. */
interface RowBodies {
  trim: Extract<TrimBody, { toSrcTime: number }>;
  cut: CutBody;
  /** a span on that speaker's own track, never sequence time */
  redact: RedactBody & { clock: "track"; track: Extract<TrackTarget, { by: "name" }> };
  spread: SpreadBody;
  merge: MergeBody;
  absorb: AbsorbBody;
  "delete-range": DeleteRangeCompBody;
  "trim-silence": Extract<TrimSilenceBody, { scope: "span" }>;
}
export type RowCommand = {
  [W in keyof RowBodies]: { write: W; body: RowBodies[W] & { comp: string }; busy: string; ok: string; after: After };
}[keyof RowBodies];

export type RefusalKind =
  | "no-span"
  | "no-clip-id"
  | "no-offer"
  | "clip-gone"
  | "neighbour-gone"
  | "no-neighbour"
  | "already-closed"
  | "too-wide"
  | "sped-clip"
  | "under-speech";
export interface Refusal {
  refused: RefusalKind;
  why: string;
  /** nothing is wrong: what was asked for is already so */
  done?: true;
}

const AGAIN = "refresh the list and try again";
const refuse = (refused: RefusalKind, why: string): Refusal => ({ refused, why });
const GONE = refuse("clip-gone", `that clip is no longer in the composition — ${AGAIN}`);
const NONE: After = { kind: "none" };
const secs = (n: number): string => n.toFixed(2) + "s";

/** The row's own stretch, to listen to after an edit that leaves it where it is. */
function ownStretch(r: CommandRow, longer = 0): { c0: number; c1: number } | null {
  if (r.compTime == null) return null;
  const end = r.compTimeEnd ?? r.compTime;
  return { c0: r.compTime, c1: Math.max(r.compTime, end + longer) };
}
const listen = (r: CommandRow): After => {
  const s = ownStretch(r);
  return s ? { kind: "listen", ...s } : NONE;
};

const kept = (clips: readonly ClipLike[], id: string | undefined): number =>
  id ? clips.findIndex((c) => c.type === "kept" && c.tauId === id) : -1;

/** One clip edge moved from `orig`: the trim, and what the status line says. A drag on the timeline
 *  makes the same write (the `edit.trim` command). */
export function trimCommand(t: { tauId: string; edge: Edge; toSrcTime: number; orig: number }, comp: string): Extract<RowCommand, { write: "trim" }> {
  const { tauId, edge, toSrcTime, orig } = t;
  const out = edge === "end" ? toSrcTime > orig : toSrcTime < orig;
  return {
    write: "trim",
    body: { comp, tauId, edge, toSrcTime },
    busy: `${out ? "extending" : "trimming"} ${edge}…`,
    ok: out ? `extended clip ${edge} (+${secs(Math.abs(toSrcTime - orig))})` : `trimmed clip ${edge}`,
    after: NONE,
  };
}

/** A stretch of the composition removed; the view then sits on the splice, where it began. */
export function deleteCommand(t0: number, t1: number, comp: string): Extract<RowCommand, { write: "delete-range" }> {
  return {
    write: "delete-range",
    body: { kind: "comp", comp, t0, t1 },
    busy: `deleting ${secs(t1 - t0)}…`,
    ok: `deleted ${secs(t1 - t0)} — one undo restores it`,
    after: { kind: "reseat", t: t0 },
  };
}

/** The clip a seam at `clips[k]`'s edge is closed against; row-policy.ts says which one counts. */
export function seamNeighbour(clips: readonly ClipLike[], k: number, edge: Edge, rule: RowPolicy["seamNeighbour"]): ClipLike | null {
  const step = edge === "start" ? -1 : 1;
  const same = (c: ClipLike): boolean => c.sourceId === clips[k].sourceId;
  for (let j = k + step; j >= 0 && j < clips.length; j += step) {
    const c = clips[j];
    if (rule === "beside" && c.type === "silence") return null;
    if (c.type !== "kept") continue; // a marker between two clips plays nothing
    if (rule === "nearest-same-recording" && !same(c)) continue;
    return rule === "beside" && !same(c) ? null : c;
  }
  return null;
}

function closeSeam(r: CommandRow, clips: readonly ClipLike[], comp: string, policy: RowPolicy): RowCommand | Refusal {
  const edge = r.seamEdge;
  if (!r.tauId || !edge) return refuse("no-offer", "this row has no seam to close");
  const k = kept(clips, r.tauId);
  const me = clips[k];
  if (me?.sourceStart == null || me.sourceEnd == null) return GONE;
  const nb = seamNeighbour(clips, k, edge, policy.seamNeighbour);
  if (nb?.sourceStart == null || nb.sourceEnd == null) return refuse("no-neighbour", "no neighbouring clip on this recording: nothing to close onto");
  const [orig, to] = edge === "start" ? [me.sourceStart, nb.sourceEnd] : [me.sourceEnd, nb.sourceStart];
  const gap = edge === "start" ? orig - to : to - orig;
  if (gap <= 0.001) return { refused: "already-closed", why: "that seam is already closed", done: true };
  // The lint decided which rows get the offer; the seam may have grown since.
  if (gap > CLOSE_SEAM_MAX_S) return refuse("too-wide", `that seam is ${secs(gap)} now — wider than a close; move the edge by hand`);
  return trimCommand({ tauId: r.tauId, edge, toSrcTime: to, orig }, comp);
}

/** The row is on a clip that plays at another speed: the clip it names, else the one under its time. */
export const onSpedClip = (r: CommandRow, clips: readonly ClipLike[]): boolean =>
  spedClipOf(clips, { tauIds: [r.tauId, r.headTauId, r.moveEdge?.tauId], t0: r.compTime, t1: r.compTimeEnd }) !== null;

/** What this action on this row writes, or why it can't be done. */
export function rowCommand(r: CommandRow, action: RowActionSpec, clips: readonly ClipLike[], comp: string, policy: RowPolicy): RowCommand | Refusal {
  if (policy.spedClip === "refuse" && onSpedClip(r, clips)) return refuse("sped-clip", SPED_WHY);
  switch (action.kind) {
    case "mute": {
      const { speaker, s0, s1 } = action.mute;
      return {
        write: "redact",
        body: { comp, clock: "track", track: trackByName(speaker), s0, s1 },
        busy: `redacting ${speaker}…`,
        ok: `redacted ${speaker}${r.rule === "tau-cut-sound" ? " over the cut" : ` ${formatTimeHundredths(s0)}–${formatTimeHundredths(s1)}`}`,
        after: listen(r),
      };
    }
    case "silence-filler": {
      const t = rowTrackSpan(r);
      if (!t) return refuse("no-span", "this row has no span on a speaker's own track");
      return {
        write: "redact",
        body: { comp, clock: "track", track: trackByName(t.speaker), s0: t.t0, s1: t.t1 },
        busy: `silencing ${t.speaker}…`,
        ok: `silenced “${r.text || "filler"}” (space kept)`,
        after: listen(r),
      };
    }
    case "spread": {
      const { first, second, d } = action.spread;
      const span = rowClipSpan(r);
      if (!span) return refuse("no-span", "no overlap span on this row");
      return {
        write: "spread",
        // a tight seam carries what its offer was priced with; crosstalk carries neither
        body: { comp, first, second, ...span, overlap: r.overlap, gap: r.gap },
        ...spreadWords(first, second, d),
        // `first` keeps their timing, so the overlap still starts where it did; `second` moved on by d
        after: { kind: "follow-spread", second, d, own: null, listen: ownStretch(r, d) },
      };
    }
    case "spread-out": {
      const s = r.spreadOut;
      if (!s) return refuse("no-offer", "this row has no spread to make");
      if (policy.afterSpread === "own-clip" && (!r.cutEdge || kept(clips, r.tauId) < 0)) return GONE;
      return {
        write: "spread",
        body: { comp, first: s.first, second: s.second, s0: s.s0, s1: s.s1, overlap: s.overlap },
        ...spreadWords(s.first, s.second, s.d),
        after: {
          kind: "follow-spread",
          second: s.second,
          d: s.d,
          own: r.tauId && r.cutEdge ? { tauId: r.tauId, edge: r.cutEdge } : null,
          listen: r.compTime == null ? null : { c0: Math.max(0, r.compTime - 1.5), c1: r.compTime + 2 },
        },
      };
    }
    case "move-edge": {
      const m = r.moveEdge;
      if (!m) return refuse("no-offer", "this row has no edge move on offer");
      if (kept(clips, m.tauId) < 0) return GONE;
      return trimCommand({ tauId: m.tauId, edge: m.edge, toSrcTime: m.toSrcTime, orig: movedFrom(m) }, comp);
    }
    case "close-seam":
      return closeSeam(r, clips, comp, policy);
    case "merge":
      // Only the run's head: the server works out how far the run goes from the document as it is.
      if (!r.headTauId) return refuse("no-clip-id", "this row doesn't say which clips to merge");
      return {
        write: "merge",
        body: { comp, headTauId: r.headTauId },
        busy: "merging run…",
        ok: "merged into 1 clip",
        after: r.compTime == null ? NONE : { kind: "show", t: r.compTime },
      };
    case "absorb": {
      // The offer was worked out from the labels, which only the server has, so it goes back as it is.
      const a = r.absorb;
      if (!r.tauId || !a) return refuse("no-offer", "this row has no neighbour to absorb it");
      if (kept(clips, r.tauId) < 0) return GONE;
      if (kept(clips, a.tauId) < 0) return refuse("neighbour-gone", `the neighbouring clip is no longer there — ${AGAIN}`);
      const side = a.side === "prev" ? "previous" : "next";
      return {
        write: "absorb",
        body: { comp, sliverTauId: r.tauId, tauId: a.tauId, edge: a.edge, toSrcTime: a.toSrcTime },
        busy: `absorbing into the ${side} clip…`,
        ok: `absorbed into the ${side} clip — comp length unchanged`,
        after: NONE,
      };
    }
    case "remove-sliver": {
      if (!r.tauId) return refuse("no-clip-id", `this row doesn't say which clip it is about — ${AGAIN}`);
      const c = clips[kept(clips, r.tauId)];
      if (c?.outStart == null || c.outEnd == null || !(c.outEnd > c.outStart)) return GONE;
      return deleteCommand(c.outStart, c.outEnd, comp);
    }
    case "trim-silence":
      if (r.srcStart == null || r.srcEnd == null) return refuse("no-span", `this row has no span — ${AGAIN}`);
      return {
        write: "trim-silence",
        body: { comp, scope: "span", s0: r.srcStart, s1: r.srcEnd, run: runOf(r), raw: r.raw },
        busy: "trimming silence…",
        ok: "silence trimmed" + (r.savedS != null ? ` (−${secs(r.savedS)})` : ""),
        after: NONE,
      };
    case "remove-filler": {
      if (r.otherTalking && policy.fillerUnderSpeech === "silence-only")
        return refuse("under-speech", "someone else is talking over this filler: a cut would take their words too");
      // No fallback to a track-clock span: that is another axis.
      const span = rowClipSpan(r);
      if (!span) return refuse("no-span", "no span on this filler");
      // The clip is a hint (an earlier edit may have split it): the server finds the one that holds
      // the span, on the row's recording.
      const { clip, refId } = fillerCutTarget(clips, r, span.s0, span.s1);
      const word = `“${r.text || "filler"}”`;
      return {
        write: "cut",
        body: { comp, tauId: clip?.tauId, refId, ...span },
        busy: `removing ${word}…`,
        ok: `removed ${word}`,
        after: { kind: "splice", ...span, sourceId: clip?.sourceId },
      };
    }
  }
}

const spreadWords = (first: string, second: string, d: number): { busy: string; ok: string } => ({
  busy: `spreading ${first} ⇄ ${second} (+${secs(d)}, big commit)…`,
  ok: `spread ${first} ⇄ ${second} (+${secs(d)})`,
});

/** The other rows this action also clears, so they leave the list with it: a seam has two faces, and
 *  closing it from either side closes both. */
export function clearedWith<R extends { rule: string; seamFrom?: number; seamTo?: number }>(r: R, action: RowActionSpec, rows: readonly R[]): R[] {
  if (action.kind !== "close-seam") return [];
  const same = (a: number | undefined, b: number | undefined): boolean => a != null && b != null && Math.abs(a - b) < 1e-6;
  return rows.filter((x) => x !== r && x.rule === "tau-cut-sound" && same(x.seamFrom, r.seamTo) && same(x.seamTo, r.seamFrom));
}

/** What an ignore (or its return) sends to know the finding by again; the caller adds its composition. */
export function ignoreBody(r: CommandRow & { rule: IgnoreBody["rule"] }, policy: RowPolicy): IgnoreBody | Refusal {
  if (r.srcStart == null || r.srcEnd == null) return refuse("no-span", "no span on this finding");
  return { rule: r.rule, speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd, run: runOf(r), text: r.text || (policy.ignoreText === "text-or-message" ? r.message : r.text) };
}
