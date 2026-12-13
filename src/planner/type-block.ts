// Editorial type (docs/editorial-type.md): what the planner adds to a `type` entry. Each written word gets the time
// it is spoken, matched against the transcript forward from the cue, so a line enters on its first word; and the
// face samples of every recording over the block go with it, for the compositor to place the lines around the face
// (src/compositor/type-layout.ts).
import type { FaceBoundsSample, Token } from "../types/timeline";

export interface TypeWordPlan {
  text: string;
  /** composition ms the word is spoken (or, unmatched, a guess after the word before it) */
  startMs: number;
  matched: boolean;
}
export interface TypeLinePlan {
  text: string;
  startMs: number;
  words: TypeWordPlan[];
}
/** A face box (0..1 of its recording) at a composition time. */
export interface TypeFaceSample {
  tMs: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** How far past the block's own words a written word is looked for, and the gap given to one that is not found. */
const LOOK_PAST_MS = 1500;
const GUESS_STEP_MS = 180;

/**
 * The block's words with their spoken times. Each written word is looked for forward from the last one found (a
 * repeated word binds to its next use), from the cue's start to a little past its end; a word the speaker didn't
 * say (or said differently) is timed just after the word before it.
 */
export function timeTypeWords(lines: string[], tokens: Token[], startMs: number, endMs: number): TypeLinePlan[] {
  let at = tokens.findIndex((t) => t.startMs >= startMs - 60);
  if (at < 0) at = tokens.length;
  let last = startMs;
  return lines.map((line) => {
    const words = line
      .split(/\s+/)
      .filter(Boolean)
      .map((text): TypeWordPlan => {
        const want = norm(text);
        for (let j = at; j < tokens.length && tokens[j].startMs <= endMs + LOOK_PAST_MS; j++) {
          const heard = norm(tokens[j].displayText ?? tokens[j].text);
          if (want && (heard === want || (want.length > 3 && heard.startsWith(want)))) {
            at = j + 1;
            last = Math.max(last, tokens[j].startMs);
            return { text, startMs: tokens[j].startMs, matched: true };
          }
        }
        last += GUESS_STEP_MS;
        return { text, startMs: Math.min(last, endMs), matched: false };
      });
    return { text: line, startMs: words.length ? words[0].startMs : startMs, words };
  });
}

/** The largest face of each recording's samples inside [startMs, endMs] (a sample either side, for a short block). */
export function typeFaces(
  faceSamplesByPath: Record<string, FaceBoundsSample[]>,
  startMs: number,
  endMs: number,
): Record<string, TypeFaceSample[]> {
  // the samples are in composition time and order already (pipeline.ts maps them through the cut, keep by keep); a
  // cut leaves gaps, so take the sample nearest each 200 ms step of the block (tMs: the step), from the take on
  // screen at that step (keepMs), never from across a seam, as getFaceBoundsAtTime does
  const out: Record<string, TypeFaceSample[]> = {};
  const r = (n: number) => Math.round(n * 1e4) / 1e4;
  for (const [src, all] of Object.entries(faceSamplesByPath)) {
    const near = all.filter((s) => s.timeMs >= startMs - 1000 && s.timeMs <= endMs + 1000);
    if (!near.length) continue;
    const picked: TypeFaceSample[] = [];
    for (let t = startMs; t <= endMs + 1; t += 200) {
      const st = Math.min(t, endMs);
      const inTake = near.filter((s) => !s.keepMs || (st >= s.keepMs[0] && st < s.keepMs[1]));
      const s = nearest(inTake.length ? inTake : near, st);
      if (Math.abs(s.timeMs - st) > 600) continue;
      const f = [...s.faces].sort((a, b) => b.width * b.height - a.width * a.height)[0];
      if (!f) continue;
      picked.push({ tMs: Math.round(Math.min(t, endMs)), x: r(f.x), y: r(f.y), w: r(f.width), h: r(f.height) });
    }
    if (picked.length) out[src] = picked;
  }
  return out;
}

/** The sample closest to `t` in samples in time order (the earlier on a tie). */
function nearest(samples: FaceBoundsSample[], t: number): FaceBoundsSample {
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].timeMs < t) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && t - samples[lo - 1].timeMs < samples[lo].timeMs - t ? samples[lo - 1] : samples[lo];
}
