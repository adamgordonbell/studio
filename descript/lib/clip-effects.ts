/**
 * clip-effects.ts — what a piece of a clip keeps of the clip's effects, as the Descript app does
 * it (docs/document-format.md, "Splitting and trimming a clip"): all of them on every piece, the
 * volume curve cropped to the piece's own span. Volume keyframes count on the recording's clock.
 *
 * Ids are not this module's: the pieces come back with the clip's own, and applyEdits gives every
 * repeat a new one, since two effects with one id make Descript refuse every edit in the project
 * (lib/effects.ts).
 *
 * Type-only imports keep this safe for the browser bundle.
 */
import type { RefT } from "./clock-types.js";
import type { AudioSegment, Effect } from "./types.js";

type Keyframe = { offset: number; value: unknown; curve?: unknown };
type Span = readonly [number, number];
type HasEffects = Pick<AudioSegment, "effects" | "offset" | "duration">;

const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
const spanOf = (a: Pick<AudioSegment, "offset" | "duration">): Span => [a.offset, a.offset + a.duration];
const isCurve = (e: Effect) => e.type === "volume" && e.keyframes.length > 0;
const curveOf = (e: Effect) => e.keyframes as Keyframe[];

/** The value `f` of the way from `a` to `b`: numbers, or lists of them. */
const between = (a: unknown, b: unknown, f: number): unknown =>
  typeof a === "number" && typeof b === "number" ? a + (b - a) * f
    : Array.isArray(a) && Array.isArray(b) && a.length === b.length ? a.map((x, i) => between(x, b[i], f))
      : a;
const same = (a: unknown, b: unknown): boolean =>
  typeof a === "number" && typeof b === "number" ? near(a, b)
    : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => same(x, b[i]))
      : JSON.stringify(a) === JSON.stringify(b);

/** A volume curve at time `t`: straight lines between keyframes, flat before the first and after
 *  the last. */
function valueAt(ks: Keyframe[], t: number): unknown {
  const i = ks.findIndex((k) => k.offset >= t);
  if (i < 0) return ks[ks.length - 1].value;
  if (i === 0) return ks[0].value;
  const [a, b] = [ks[i - 1], ks[i]];
  return b.offset === a.offset ? b.value : between(a.value, b.value, (t - a.offset) / (b.offset - a.offset));
}

/** The keyframes inside `[lo, hi]`, and one at an edge the curve is changing across, at the value
 *  it has there. A curve flat across the whole span is one keyframe. The same array when nothing
 *  is outside. (The app's `EA`.) */
function cropCurve(ks: Keyframe[], [lo, hi]: Span): Keyframe[] {
  const inside = ks.filter((k) => (k.offset > lo || near(k.offset, lo)) && (k.offset < hi || near(k.offset, hi)));
  if (inside.length === ks.length) return ks;
  const before = ks.filter((k) => k.offset < lo && !near(k.offset, lo)).at(-1);
  const after = ks.find((k) => k.offset > hi && !near(k.offset, hi));
  if (inside.length === 0 && (!before || !after || same(before.value, after.value))) {
    if (before) return [{ ...before, offset: lo }];
    if (after) return [{ ...after, offset: hi }];
  }
  const next = inside[0] ?? after;
  const last = inside.at(-1) ?? before;
  const out = [...inside];
  if (before && next && !near(next.offset, lo) && !same(before.value, next.value)) out.unshift({ ...before, offset: lo, value: valueAt(ks, lo) });
  if (after && last && !near(last.offset, hi) && !same(last.value, after.value)) out.push({ ...after, offset: hi, value: valueAt(ks, hi) });
  return out;
}

/** The clip's effects as a piece playing `[offset, offset + duration]` has them, ids included. A
 *  span the clip has exactly takes them as they are. */
export function effectsOfPiece(clip: HasEffects, offset: RefT, duration: number): Effect[] {
  const effects = clip.effects ?? [];
  if (offset === clip.offset && duration === clip.duration) return effects;
  return effects.map((e) => {
    if (!isCurve(e)) return e;
    const ks = cropCurve(curveOf(e), [offset, offset + duration]);
    return ks === e.keyframes ? e : { ...e, keyframes: ks as Effect["keyframes"] };
  });
}

/** Are a piece's effects what a cut leaves of the clip's? By what plays over the piece's span,
 *  ids aside: a piece of a piece has its edge values worked out twice. */
export function hasEffectsOf(clip: HasEffects, piece: HasEffects): boolean {
  const want = effectsOfPiece(clip, piece.offset, piece.duration);
  const have = piece.effects ?? [];
  const rest = ({ id: _id, keyframes: _k, ...e }: Effect) => JSON.stringify(e);
  const [lo, hi] = spanOf(piece);
  return want.length === have.length && want.every((w, i) => {
    const h = have[i];
    if (rest(w) !== rest(h)) return false;
    const [a, b] = [curveOf(w), curveOf(h)];
    if (!isCurve(w) || !isCurve(h) || [...a, ...b].some((k) => k.curve !== undefined)) return same(a, b);
    return [lo, hi, ...[...a, ...b].map((k) => k.offset).filter((t) => t > lo && t < hi)].every((t) => same(valueAt(a, t), valueAt(b, t)));
  });
}

/** `effects` with the ids of `ids`, one for one, where the two lists match in length. */
export const withIdsOf = (effects: Effect[], ids: Effect[] | undefined): Effect[] =>
  ids?.length === effects.length ? effects.map((e, i) => (ids[i].id ? { ...e, id: ids[i].id } : e)) : effects;
