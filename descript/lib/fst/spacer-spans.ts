/**
 * spacer-spans.ts — which stretch of the recording each silence on a track hides.
 *
 * In: a track's clips and its recording's ref. Out: a span for each silence, or null where the clips around it
 * do not say. Pure.
 */
import { plus, type RefT } from "../clock-types.js";
import { renderedDuration } from "../coordinate-clock.js";
import type { Tau } from "../types.js";
import type { Band } from "./action-log.js";
import { recordedUnder, silencedIn } from "./removed-spans.js";

/** s — a silence is as long as what it hides when the two are this near */
const EPS = 5e-3;

export interface SpacerSpan<C extends RefT = RefT> {
  tau: Tau<C>;
  /** the spacer's slice of the lane's SOURCE clock (what its gain:0 gap displaced) */
  src: Band | null; // null = unmappable (neighbour gap disagrees with spacer length)
  /** the speed of the clip beside it, which what it displaced played at */
  speed: number | undefined;
}

/** Assign each gain:0 spacer in a track scene its displaced source range, by
 *  interpolating between the surrounding same-ref audio taus. A run of spacers between
 *  audio neighbours splits the gap sequentially; a run at the scene edge infers from
 *  its one audio side; a run whose durations disagree with the neighbour gap (alignment
 *  broken by a foreign edit) maps to null — the guard treats those as gone. */
export function mapSpacers<C extends RefT>(taus: Tau<C>[], refId: string): SpacerSpan<C>[] {
  const out: SpacerSpan<C>[] = [];
  let run: Tau<C>[] = [];
  let left: { end: RefT; speed?: number } | null = null;
  const flush = (right: { start: RefT; speed?: number } | null): void => {
    if (run.length === 0) return;
    const plays = run.map((t) => renderedDuration(t.audioSegment));
    const from = left && right ? silencedIn<{ speed?: number }>(plays.reduce((s, d) => s + d, 0), right.start - left.end, [left, right], EPS) : (left ?? right);
    const speed = from?.speed;
    const lens = plays.map((d) => recordedUnder(d, { speed }));
    const total = lens.reduce((s, d) => s + d, 0);
    let cursor: RefT | null = null;
    if (left && right) cursor = from ? left.end : null;
    else if (left) cursor = left.end;
    else if (right) cursor = plus(right.start, -total);
    run.forEach((t, k) => {
      const d = lens[k];
      // The run's last spacer ends where the audio after it starts, to the bit: `cursor + d`
      // can land an ulp off (36.790978342765015 for 36.79097834276501), and a redo would then
      // re-cut there, an ulp from the silence it redoes.
      const end = cursor == null ? null : k === run.length - 1 && right && left ? right.start : plus(cursor, d);
      out.push({ tau: t, src: cursor == null || end == null ? null : [cursor, end], speed });
      if (cursor != null) cursor = plus(cursor, d);
    });
    run = [];
  };
  for (const t of taus) {
    const a = t.audioSegment;
    if (a && !a.mediaRefId) {
      run.push(t);
    } else if (a?.mediaRefId === refId && a.offset != null && a.duration != null) {
      flush({ start: a.offset, speed: a.speed });
      left = { end: plus(a.offset, a.duration), speed: a.speed };
    } else {
      // foreign-ref clip breaks the interpolation chain
      flush(null);
      left = null;
    }
  }
  flush(null);
  return out;
}
