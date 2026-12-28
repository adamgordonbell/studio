/**
 * room-fill.ts — the room heard under a pause that was put in.
 *
 *   in      a stretch of finished mix around one gap, and where the gap is
 *   out     the same samples with the gap filled, or why it stays silent
 *   owns    which bit of quiet tape is used, how it is stretched and faded
 *   not     which clips are gaps (lib/spacer.ts), reading and writing the file (cli/export-wav.ts)
 *
 * A gap plays digital silence. Where the tape around it has a room you can hear, the room stops and
 * starts again, and that hole is what the ear catches. So the gap gets a quiet moment of the tape beside
 * it. Tape whose quiet is already silent (a noise gate) has no room to match, and its gaps stay as they are.
 */

/** s — how far either side to look for quiet tape. */
export const ROOM_REACH_S = 45;
/** dB under the voice — under this no room is heard, and silence matches it. */
export const ROOM_HEARD_DB = -55;
/** dB under the voice — a frame this far down is nobody talking. */
const QUIET_UNDER_DB = -25;
/** dB — how far a frame may be from the usual quiet: under it a dip, over it a breath or a word's tail. */
const NEAR_DB = [6, 9];
/** s — the least tape worth repeating; shorter hums. */
const LEAST_S = 0.06;
/** s — a gap this many times its tape is left alone: the repeat would be heard. */
const MOST_REPEATS = 6;
/** s — the clips beside a gap fade over this much; the room fades the other way under them. */
export const RAMP_S = 0.005;
const FRAME_S = 0.005;

/** Half-open sample range. */
export type Span = [from: number, to: number];
export type RoomFill = { filled: true; roomDb: number; tape: number } | { filled: false; why: "no room heard" | "no quiet tape near" };

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

/** s — a dead stretch shorter than this is over before it is heard. */
export const DEAD_MIN_S = 0.04;

/** Where the mix is digital silence: every track is off at once, as where two mutes overlap. Tape is never
 *  that silent, so no recorded quiet is taken for it. */
export function deadStretches(pcm: Int16Array, sr: number): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < pcm.length; i++) {
    if (pcm[i] !== 0) continue;
    let e = i;
    while (e < pcm.length && pcm[e] === 0) e++;
    if (e - i >= DEAD_MIN_S * sr) out.push([i, e]);
    i = e;
  }
  return out;
}

/** Fill `gap` in `pcm`, in place. `gaps`: every gap in these samples; none of them is tape. */
export function fillGap(pcm: Int16Array, gap: Span, gaps: Span[], sr: number): RoomFill {
  const hop = Math.round(FRAME_S * sr), n = Math.floor(pcm.length / hop);
  const inGap = new Uint8Array(n);
  for (const [a, b] of gaps) for (let f = Math.max(0, Math.floor(a / hop) - 1); f <= Math.min(n - 1, Math.ceil(b / hop)); f++) inGap[f] = 1;
  const db = Array.from({ length: n }, (_, f) => {
    let s = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) s += (pcm[i] / 32768) ** 2;
    return 10 * Math.log10(s / hop + 1e-12);
  });
  const tape = db.filter((_, f) => !inGap[f]).sort((x, y) => x - y);
  if (tape.length === 0) return { filled: false, why: "no quiet tape near" };
  const voice = percentile(tape, 0.9);
  const quiet = tape.filter((d) => d < voice + QUIET_UNDER_DB);
  if (quiet.length === 0) return { filled: false, why: "no quiet tape near" };
  const room = percentile(quiet, 0.5);
  if (room < voice + ROOM_HEARD_DB) return { filled: false, why: "no room heard" };

  const ramp = Math.round(RAMP_S * sr), from = Math.max(0, gap[0] - ramp), to = Math.min(pcm.length, gap[1] + ramp);
  const need = Math.ceil((to - from) / hop), least = Math.max(Math.ceil(LEAST_S / FRAME_S), Math.ceil(need / MOST_REPEATS));
  let best: { f: number; len: number; off: number } | null = null;
  for (const near of NEAR_DB) {
    for (let f = 0; f < n; f++) {
      let e = f;
      while (e < n && !inGap[e] && db[e] < voice + QUIET_UNDER_DB && Math.abs(db[e] - room) <= near) e++;
      // every start of the run is a candidate for its first `need` frames; a run shorter than that only once, whole
      for (let s = f; s < e && (s === f || s + need <= e); s++) {
        const len = Math.min(need, e - s);
        if (len < least) break;
        const off = Math.abs(db.slice(s, s + len).reduce((x, y) => x + y, 0) / len - room);
        if (!best || len > best.len || (len === best.len && off < best.off)) best = { f: s, len, off };
      }
      f = Math.max(f, e);
    }
    if (best) break;
  }
  if (!best) return { filled: false, why: "no quiet tape near" };

  const src = Float64Array.from(pcm.subarray(best.f * hop, (best.f + best.len) * hop));
  for (let i = from; i < to; i++) {
    // to and fro over the tape: each turn meets itself, so there is no seam to hear
    const k = (i - from) % (2 * src.length - 2), v = src[k < src.length ? k : 2 * src.length - 2 - k];
    const g = Math.min(1, (i - from + 0.5) / ramp, (to - i - 0.5) / ramp);
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] + v * g)));
  }
  return { filled: true, roomDb: room - voice, tape: (best.len * hop) / sr };
}
