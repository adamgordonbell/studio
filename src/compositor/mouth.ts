// A recording's mouth track, as evaluate() reads it: the open mouth's outline on each analysed frame, picked the way
// the renderer picks the picture (by the file's own timestamps, a millisecond late) and drawn as a smooth closed
// curve in the source's pixels. src/tools/mouth.ts makes the track (Apple Vision landmarks, smoothed over time);
// docs/effects.md has the format. Pure: no files, so the bundle can use it too.

/** One analysed frame. `m` is the mouth opening's 8 control points as fractions of the frame (x, y, …): the left
 *  corner, three points along the upper teeth edge left to right, the right corner, three along the lower edge
 *  right to left. Absent when there is no face or the mouth is closed. */
export interface MouthSample {
  t: number;
  m?: number[];
}

export interface MouthTrack {
  version: 1;
  /** what made it: a new analyser version is a new track (src/tools/mouth.ts ANALYSER) */
  analyser: string;
  /** the recording, by name, and its picture hash (src/lib/cache.ts pictureHash): the track's key */
  video: string;
  hash: string;
  /** stretches of the recording that were analysed, ms, sorted and disjoint */
  ranges: [number, number][];
  /** one per analysed frame, by time (the file's own timestamps, ms) */
  samples: MouthSample[];
}

/** As evaluate.ts FRAME_PICK_LEAD_MS: the frame on screen is the last one at or before the time a ms later. */
const LEAD_MS = 1.0;
/** A sample further than this from the time asked is another frame's: none (outside what was analysed). */
const MAX_GAP_MS = 100;
/** Points per control point of the closed curve (8 × 4 = 32: the shader's limit, renderer/src/effects.rs). */
const SUBDIV = 4;

/** The sample on screen at `tMs` of the recording, or undefined outside what was analysed. */
export function mouthSampleAt(track: MouthTrack, tMs: number): MouthSample | undefined {
  const s = track.samples;
  const at = tMs + LEAD_MS;
  let lo = 0;
  let hi = s.length - 1;
  if (hi < 0 || s[0].t > at) return undefined;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid].t <= at) lo = mid;
    else hi = mid - 1;
  }
  return at - s[lo].t <= MAX_GAP_MS ? s[lo] : undefined;
}

/**
 * The closed Catmull-Rom curve through the control points (fractions), in pixels of a w × h frame, rounded to a
 * tenth: x, y, x, y, … SUBDIV points per control point.
 */
export function mouthOutline(m: number[], w: number, h: number): number[] {
  const n = m.length / 2;
  const P = (i: number): [number, number] => {
    const k = ((i % n) + n) % n;
    return [m[2 * k] * w, m[2 * k + 1] * h];
  };
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const [p0, p1, p2, p3] = [P(i - 1), P(i), P(i + 1), P(i + 2)];
    for (let j = 0; j < SUBDIV; j++) {
      const t = j / SUBDIV;
      const t2 = t * t;
      const t3 = t2 * t;
      for (const c of [0, 1]) {
        const v =
          0.5 *
          (2 * p1[c] +
            (-p0[c] + p2[c]) * t +
            (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 +
            (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3);
        out.push(Math.round(v * 10) / 10);
      }
    }
  }
  return out;
}

/** The mouth outline on screen at `tMs`, in pixels of a w × h source, or undefined (none there). */
export function mouthAt(track: MouthTrack, tMs: number, w: number, h: number): number[] | undefined {
  const m = mouthSampleAt(track, tMs)?.m;
  return m ? mouthOutline(m, w, h) : undefined;
}
