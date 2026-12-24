/**
 * tiling.ts — a labeling: what one track holds at every instant of a span, as a value.
 *
 * The tiler (python/tile.py) covers a recording with tiles of three kinds, with no gap and no
 * overlap. A `Tiling<C>` is that cover, on the clock `C` its times are on, and the questions asked
 * of it: what is at an instant, what is over a stretch, is all of a stretch silent, and the same
 * labels on the clock of whatever plays the recording. It knows nothing of files or projects
 * (lib/labels.ts reads them, lib/label-lift.ts knows which track is whose).
 *
 * What a tiler measured is a `RecordedTiling`: the recording, whatever a track does with it. What a track
 * plays of it is an `EditedTiling` (`editedTiling`), still on the recording's clock. Code that takes one
 * cannot be handed the other.
 *
 * `Tiling.of` is the one way in from outside and refuses what is not a cover. What the operations
 * make is a cover too (test/tiling.test.ts holds them to it).
 */

import { joined, outOf, outEnd, AT_EDGE, SAME, type Seg, type Stretch, type TrackSeg } from "./coordinate-clock.js";
import { earlier, later, zero, type Clocked, type TrackT } from "./clock-types.js";
import { WORD_OCCUPANCY } from "./word-slice.js";

/** What the tiler calls a stretch of a recording. A breath, a laugh, the other speaker heard through
 *  and a word the transcript missed are all `noise`. */
export const KINDS = ["word", "silence", "noise"] as const;
export type Kind = (typeof KINDS)[number];
/** What is on the far side of a word's edge: another tile, or the end of the recording. */
export type EdgeKind = Kind | "clip";

/** What was measured of a word tile. The whole format: docs/labels-format.md. */
export interface WordFacts {
  /** the neighbour tile's kind on each side, in the recording */
  startKind?: EdgeKind;
  endKind?: EdgeKind;
  /** dB over the noise floor at each edge (about 0 = dips to it) */
  startDb?: number;
  endDb?: number;
  /** does Descript's own transcript agree with this tile one to one; `sttWhy`: the check that failed */
  sttOk?: boolean;
  sttWhy?: string;
  /** filler words only: distance from the speaker's own clear ones, and whether that is near enough */
  imprint?: number;
  imprintOk?: boolean;
  startDbR?: number;
  endDbR?: number;
}
export interface WordTile<C extends Clocked> extends WordFacts {
  kind: "word";
  w: string;
  start: C;
  end: C;
  /** the true dip near each edge, where a wider search found a better one. Not lifted. */
  startR?: C;
  endR?: C;
  /** only this much of the word plays (`editedTiling`): an edge of it is a cut's, not the word's own */
  part?: true;
}
/** `unlabelled`: sound no label speaks for. No file holds one: it is what lifting and combining make of
 *  a recording that plays on past its labels, or has none. */
export interface OtherTile<C extends Clocked> {
  kind: Exclude<Kind, "word"> | "unlabelled";
  w: "";
  start: C;
  end: C;
  /** Silent because the track does not play it (a mute, a cut), and what the recording has there. Only on
   *  the silences `editedTiling` makes. */
  muted?: Kind;
}
export type Tile<C extends Clocked> = WordTile<C> | OtherTile<C>;
type Named = Pick<OtherTile<TrackT>, "kind" | "w">;
const SILENCE: Named = { kind: "silence", w: "" };
const UNLABELLED: Named = { kind: "unlabelled", w: "" };

export const isSilence = (t: { kind: string }): boolean => t.kind === "silence";
const isWord = <C extends Clocked>(t: Tile<C>): t is WordTile<C> => t.kind === "word";

/** s — the tiler's times are rounded to 1 ms, and it leaves a hole of up to 1 ms as it is. */
const ROUNDING = 0.002 + SAME;
/** Of several tracks heard at once, which kind the mix is. */
const RANK: Record<OtherTile<TrackT>["kind"] | "word", number> = { word: 4, noise: 3, unlabelled: 2, silence: 1 };

export class Tiling<C extends Clocked> {
  private readonly runsOf = new Map<string, Stretch<C>[]>();
  private wordTiles: readonly WordTile<C>[] | undefined;
  private constructor(readonly tiles: readonly Tile<C>[]) {}

  /**
   * The cover these tiles are, or an error saying where they are not one. Two shapes the tiler is known
   * to have written are put right: a tile of no length (words squeezed out before tile-v13) labels no
   * time and is left out, and tiles that miss each other by its rounding are made to meet.
   */
  static of<C extends Clocked>(tiles: readonly Tile<C>[]): Tiling<C> {
    const out: Tile<C>[] = [];
    for (const t of tiles) {
      if (t.end === t.start) continue;
      const last = out.at(-1);
      if (last && last.end !== t.start && Math.abs(last.end - t.start) <= ROUNDING) out[out.length - 1] = { ...last, end: t.start };
      const prev = out.at(-1);
      const bad = !(t.end > t.start) ? "ends before it starts" : !prev ? null : prev.end < t.start ? `leaves a hole after ${prev.end}` : prev.end > t.start || prev.end <= prev.start ? `overlaps the tile before it, to ${prev.end}` : null;
      if (bad) throw new Error(`the ${t.kind} tile at ${t.start}–${t.end} ${bad}`);
      out.push(t);
    }
    return new Tiling(out);
  }

  /** The labels of a track that has none: all it plays is unlabelled. */
  static none<C extends Clocked>(): Tiling<C> {
    return new Tiling<C>([]);
  }

  get start(): C {
    return this.tiles.length ? this.tiles[0].start : zero<C>();
  }
  get end(): C {
    return this.tiles.at(-1)?.end ?? zero<C>();
  }
  get words(): readonly WordTile<C>[] {
    return (this.wordTiles ??= this.tiles.filter(isWord));
  }

  /** The index of the first tile that ends after `t`. */
  private after(t: number): number {
    let lo = 0, hi = this.tiles.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (this.tiles[m].end > t) hi = m;
      else lo = m + 1;
    }
    return lo;
  }

  /** The tile an instant is in (an edge is the later tile's), and the ones before and after it. */
  near(t: C): { tile: Tile<C>; before?: Tile<C>; after?: Tile<C> } | undefined {
    const k = this.after(t);
    return k < this.tiles.length && this.tiles[k].start <= t ? { tile: this.tiles[k], before: this.tiles[k - 1], after: this.tiles[k + 1] } : undefined;
  }
  at(t: C): Tile<C> | undefined {
    return this.near(t)?.tile;
  }

  /** The tiles with some of (a, b) in them, whole. */
  over(a: C, b: C): readonly Tile<C>[] {
    const from = this.after(a);
    let to = from;
    while (to < this.tiles.length && this.tiles[to].start < b) to++;
    return this.tiles.slice(from, to);
  }

  /** What keeps [a, b] from being `is` all through: the first tile that is not, or `outside` where the
   *  labels do not reach. Null when nothing does. An edge may be `AT_EDGE` off. */
  breaks(a: C, b: C, is: (t: Tile<C>) => boolean): Tile<C> | "outside" | null {
    if (!this.tiles.length || a < this.start - AT_EDGE || b > this.end + AT_EDGE) return "outside";
    for (let k = this.after(a + AT_EDGE); k < this.tiles.length; k++) {
      if (!is(this.tiles[k])) return this.tiles[k];
      if (this.tiles[k].end >= b - AT_EDGE) return null;
    }
    return "outside";
  }
  /** Whether there is a stretch [a, b], and all of it is `is`. */
  every(a: C, b: C, is: (t: Tile<C>) => boolean): boolean {
    return b > a && this.breaks(a, b, is) === null;
  }

  /** The stretches of one kind, each as long as it lasts. */
  runs(kind: Tile<C>["kind"]): readonly Stretch<C>[] {
    let runs = this.runsOf.get(kind);
    if (!runs) {
      runs = [];
      for (const t of this.tiles) {
        if (t.kind !== kind) continue;
        const last = runs.at(-1);
        if (last && last.end === t.start) last.end = t.end;
        else runs.push({ start: t.start, end: t.end });
      }
      this.runsOf.set(kind, runs);
    }
    return runs;
  }

  /**
   * These labels where the recording is heard, on the clock of what plays it (`segs`, in order; a piece
   * of another recording than `refId` has no labels here). A tile is cut where the playing is: what was
   * taken out is gone, what stands between two pieces is silence, and a word only part of which plays
   * is that part, without the measure of an edge it no longer has.
   */
  lift<Out extends Clocked>(segs: readonly Seg<Out, C>[], refId: string): Tiling<Out> {
    const out: Tile<Out>[] = [];
    let from: { tile: Named | Tile<C>; hi: number } | undefined; // what the last tile was cut from, and to where
    const lay = (tile: Named | Tile<C>, end: Out, lo = 0, hi = 0): void => {
      const last = out.at(-1), start = last?.end ?? zero<Out>();
      if (end - start <= SAME) return;
      const on = last?.kind === tile.kind && (tile.kind !== "word" || (from?.tile === tile && lo >= from.hi - SAME));
      from = { tile, hi };
      if (tile.kind !== "word") {
        if (on) last.end = end;
        else out.push({ kind: tile.kind, w: "", start, end });
        return;
      }
      const word = tile;
      let piece: WordTile<Out>;
      if (on) piece = last as WordTile<Out>;
      else {
        const { startR, endR, startDbR, endDbR, ...facts } = word;
        void [startR, endR, startDbR, endDbR]; // measured on the recording, and not lifted
        piece = { ...facts, start, end };
        if (lo > word.start + SAME) { delete piece.startKind; delete piece.startDb; }
        out.push(piece);
      }
      piece.end = end;
      if (hi < word.end - SAME) { delete piece.endKind; delete piece.endDb; }
      else { piece.endKind = word.endKind; piece.endDb = word.endDb; }
    };
    for (const s of segs) {
      lay(SILENCE, s.outStart);
      if (s.refId === refId) {
        if (s.srcStart < this.start) lay(UNLABELLED, outOf(s, earlier<Clocked>(this.start, s.srcEnd) as C));
        for (const t of this.over(s.srcStart, s.srcEnd)) lay(t, t.end >= s.srcEnd ? outEnd(s) : outOf(s, t.end), Math.max(t.start, s.srcStart), Math.min(t.end, s.srcEnd));
      }
      lay(UNLABELLED, outEnd(s)); // whatever of the piece no label reached
    }
    return new Tiling(out);
  }

  /** Several tracks heard together: a word where anyone speaks (the first track's, if several do),
   *  silence only where every track that plays is silent. */
  static combine<C extends Clocked>(all: readonly Tiling<C>[]): Tiling<C> {
    const present = all.filter((t) => t.tiles.length);
    if (present.length <= 1) return present[0] ?? Tiling.none<C>();
    const edges = [...new Set(present.flatMap((t) => [t.start, ...t.tiles.map((x) => x.end)]))].sort((a, b) => a - b);
    const cursor = present.map(() => 0);
    const out: Tile<C>[] = [];
    let from: Tile<C> | undefined;
    let start = edges[0];
    for (const end of edges.slice(1)) {
      if (end - start <= SAME) continue;
      const mid = (start + end) / 2;
      let top: Tile<C> | undefined;
      for (const [k, { tiles }] of present.entries()) {
        while (cursor[k] < tiles.length && tiles[cursor[k]].end <= mid) cursor[k]++;
        const t = tiles.at(cursor[k]);
        if (t && t.start <= mid && (!top || RANK[t.kind] > RANK[top.kind])) top = t;
      }
      const now: Named | Tile<C> = top ?? UNLABELLED, last = out.at(-1);
      if (last && last.kind === now.kind && (now.kind !== "word" || from === top)) last.end = end;
      else out.push(now.kind === "word" ? { kind: "word", w: now.w, start, end } : { kind: now.kind, w: "", start, end });
      from = top;
      start = end;
    }
    return new Tiling(out);
  }
}

declare const form: unique symbol;
/** A labeling of a recording as measured. No edit of a track changes it. */
export type RecordedTiling = Tiling<TrackT> & { readonly [form]: "recorded" };
/** The same recording as one track plays it: silent where the track plays nothing. */
export type EditedTiling = Tiling<TrackT> & { readonly [form]: "edited" };

/** Mint: tiles measured on a recording (a labeling file, a fixture). */
export const recordedTiling = (tiles: readonly Tile<TrackT>[]): RecordedTiling => Tiling.of(tiles) as RecordedTiling;
/** The labels of a recording that has none. */
export const noRecordedTiling = (): RecordedTiling => Tiling.none<TrackT>() as RecordedTiling;

/**
 * A recording's labels with a track's edits laid over them: `plays` is what the track plays of the
 * recording (`trackClock`), in any order. Where it plays nothing there is silence, which says in `muted`
 * what the recording has there. A word stays a word where the track plays half of it or more in one piece
 * (`WORD_OCCUPANCY`, the rule for a clip's text), cut to that piece and without the measure of an edge it no
 * longer has; what is heard of any other word is a sound with no word, `noise`. A clip's edge within
 * `AT_EDGE` of a tile's is that tile's.
 */
export function editedTiling(recorded: RecordedTiling, plays: readonly TrackSeg[], refId: string): EditedTiling {
  const played: Stretch<TrackT>[] = [];
  for (const s of joined(plays.flatMap((p) => (p.refId === refId ? [{ start: p.srcStart, end: p.srcEnd }] : [])))) {
    const last = played.at(-1);
    if (last && s.start - last.end <= AT_EDGE) last.end = s.end;
    else played.push(s);
  }
  const out: Tile<TrackT>[] = [];
  let changed = false, from = 0;
  for (const t of recorded.tiles) {
    const eps = Math.min(AT_EDGE, (t.end - t.start) / 2);
    while (from < played.length && played[from].end <= t.start + eps) from++;
    // the pieces of the tile, in turn played and not
    const pieces: (Stretch<TrackT> & { heard: boolean })[] = [];
    const piece = (end: TrackT, heard: boolean): void => {
      const start = pieces.at(-1)?.end ?? t.start;
      if (end > start) pieces.push({ start, end, heard });
    };
    for (let k = from; k < played.length && played[k].start < t.end - eps; k++) {
      const { start, end } = played[k];
      piece(start <= t.start + eps ? t.start : start, false);
      piece(end >= t.end - eps ? t.end : end, true);
    }
    piece(t.end, false);
    if (pieces.length === 1 && pieces[0].heard) {
      out.push(t);
      continue;
    }
    changed = true;
    const kept = t.kind === "word" ? pieces.find((p) => p.heard && p.end - p.start >= (t.end - t.start) * WORD_OCCUPANCY - SAME) : undefined;
    for (const p of pieces) {
      const { start, end } = p;
      if (!p.heard) out.push({ kind: "silence", w: "", start, end, ...(t.kind === "unlabelled" ? {} : { muted: t.kind }) });
      else if (t.kind !== "word") out.push({ kind: t.kind, w: "", start, end });
      else if (p === kept) out.push(partOf(t, later(t.start, start), earlier(t.end, end)));
      else out.push({ kind: "noise", w: "", start, end });
    }
  }
  const laid: Tiling<TrackT> = changed ? Tiling.of(out) : recorded;
  return laid as EditedTiling;
}

/** The part of a word from `start` to `end`: a cut edge has no measure, and the wider search's dips go. */
function partOf(word: WordTile<TrackT>, start: TrackT, end: TrackT): WordTile<TrackT> {
  const { startR, endR, startDbR, endDbR, ...rest } = word;
  void [startR, endR, startDbR, endDbR];
  const part: WordTile<TrackT> = { ...rest, start, end, part: true };
  if (start > word.start) { delete part.startKind; delete part.startDb; }
  if (end < word.end) { delete part.endKind; delete part.endDb; }
  return part;
}
