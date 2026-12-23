/**
 * sped-clips.ts — clips played at another speed, which the editor shows but does not edit.
 *
 * The client's gestures read a clip as one composition second per source second, which a sped
 * clip is not. Only that clip is affected: every other clip's composition times come from the
 * derive, which counts rendered durations. So the refusal is per clip: a gesture may run up to
 * a sped clip's edge and never into it.
 */

/** The fields of a view segment this module reads (derive's ViewSegment, or a clip of the CLI's). */
export interface ClipLike {
  type: string;
  tauId?: string;
  sourceId?: string;
  speed?: number;
  outStart?: number;
  outEnd?: number;
  sourceStart?: number;
  sourceEnd?: number;
}

/** What the editor's hover says on a sped clip. */
export const SPED_WHY =
  "sped clip — not editable here: it plays at another speed, and this editor's gestures assume normal speed. Edit it in Descript.";

const otherSpeed = (speed: number | undefined): boolean => speed != null && Math.abs(speed - 1) > 1e-6;

/** The clip plays at a speed other than 1. */
export const isSped = (s: ClipLike): boolean => s.type === "kept" && otherSpeed(s.speed);

/** The same of a clip as the document has it. */
export const playsSped = (a: { mediaRefId?: string; speed?: number } | undefined): boolean => !!a?.mediaRefId && otherSpeed(a.speed);

/** Where the sped clips sit on the composition's clock. */
export function spedInComp(segs: readonly ClipLike[]): [number, number][] {
  return segs.flatMap((s) => (isSped(s) && s.outStart != null && s.outEnd != null ? [[s.outStart, s.outEnd]] : []));
}

/** The stretches of one recording the sped clips play, on that recording's clock. */
export function spedInSource(segs: readonly ClipLike[], ref: string | null | undefined): [number, number][] {
  return segs.flatMap((s) =>
    isSped(s) && (s.sourceId ?? null) === (ref ?? null) && s.sourceStart != null && s.sourceEnd != null
      ? [[s.sourceStart, s.sourceEnd]]
      : [],
  );
}

/** How far a gesture that starts at `t` may travel before it meets one of `spans`; null when it
 *  starts inside one. An edge belongs to the free side. */
export function roomAround(spans: readonly [number, number][], t: number): [number, number] | null {
  let lo = -Infinity;
  let hi = Infinity;
  for (const [a, b] of spans) {
    if (t > a && t < b) return null;
    if (b <= t) lo = Math.max(lo, b);
    else hi = Math.min(hi, a);
  }
  return [lo, hi];
}

/** The sped clip a finding is on: the clip it names, else the one its composition time is in. */
export function spedClipOf(
  segs: readonly ClipLike[],
  at: { tauIds?: readonly (string | undefined)[]; t0?: number | null; t1?: number | null },
): ClipLike | null {
  const ids = (at.tauIds ?? []).filter((x) => x != null);
  const named = segs.filter((s) => s.tauId != null && ids.includes(s.tauId));
  if (named.length) return named.find(isSped) ?? null;
  const { t0 } = at;
  if (t0 == null) return null;
  const t1 = at.t1 ?? t0;
  return (
    segs.find(
      (s) =>
        isSped(s) &&
        s.outStart != null &&
        s.outEnd != null &&
        (t1 > t0 ? t0 < s.outEnd && t1 > s.outStart : t0 >= s.outStart && t0 < s.outEnd),
    ) ?? null
  );
}
