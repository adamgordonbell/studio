// client/chain/view.ts — the chain page's arithmetic: which stretch is on screen, and how a level
// becomes a height or a colour.
//
// Plain values in and out; tested in test/chain-view.test.ts. main.ts keeps the DOM, the tiles and
// the transport.

export type WaveView = "peak" | "rms" | "db";
export type Stretch = [start: number, end: number];

/** The stretch [a, b] as it can be shown: at least 0.4 s, at most the whole recording, inside it. */
export function clampView(a: number, b: number, duration: number): Stretch {
  const span = Math.max(0.4, Math.min(duration || 1, b - a));
  const start = Math.max(0, Math.min((duration || span) - span, a));
  return [start, start + span];
}

/** `view` at `factor` times its length, holding the playhead (or the near end) where it is on screen. */
export function zoomView([v0, v1]: Stretch, factor: number, playhead: number): Stretch {
  const span = (v1 - v0) * factor, anchor = Math.max(v0, Math.min(v1, playhead));
  const frac = (anchor - v0) / (v1 - v0 || 1);
  return [anchor - span * frac, anchor - span * frac + span];
}

/** Where a followed playhead sits across the screen. */
const FOLLOW_POS = 0.35;

/** The view that keeps the playhead on screen, or null when it already does. Followed, the window
 *  slides with it so one spot can be watched across the lanes; otherwise it moves only as the
 *  playhead would leave. */
export function viewToShow([v0, v1]: Stretch, playhead: number, follow: boolean): Stretch | null {
  const span = v1 - v0;
  let start: number;
  if (follow) {
    start = Math.max(0, playhead - span * FOLLOW_POS);
    if (Math.abs(start - v0) < span * 1e-3) return null;
  } else if (playhead < v0 + span * 0.05) start = playhead - span * 0.4;
  else if (playhead > v1 - span * 0.05) start = playhead - span * 0.6;
  else return null;
  return [start, start + span];
}

/** Amplitudes below this read as silence on the dB scale. */
const DB_FLOOR = -72;
/** A signed amplitude as a signed 0..1 height on the scale shown. */
export function scaleAmp(v: number, view: WaveView): number {
  if (view !== "db") return v;
  const db = 20 * Math.log10(Math.abs(v)); // 0 → −∞, under the floor
  if (db <= DB_FLOOR) return 0;
  const h = (db - DB_FLOOR) / -DB_FLOOR;
  return v < 0 ? -h : h;
}

/** 256 colours, one per spectrogram byte: the palette's stops stretched between the two points. */
export function paletteLut(stops: readonly (readonly number[])[], blackPt: number, whitePt: number): Uint8Array<ArrayBuffer> {
  const lut = new Uint8Array(256 * 3);
  const lo = Math.min(blackPt, whitePt - 1), hi = Math.max(whitePt, lo + 1);
  for (let i = 0; i < 256; i++) {
    const u = Math.max(0, Math.min(1, (i - lo) / (hi - lo)));
    const t = u * (stops.length - 1), j = Math.min(stops.length - 2, Math.floor(t)), f = t - j;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = stops[j][c] + (stops[j + 1][c] - stops[j][c]) * f;
  }
  return lut;
}
