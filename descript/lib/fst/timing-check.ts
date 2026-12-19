/**
 * fst/timing-check.ts — the timing invariant: did an edit move any word it did not mean to?
 *
 * After an edit, every track word the edit KEPT still plays the same stretch of the same
 * recording at the same sequence time as before: same media ref, same source start and end,
 * same sequence start and end (within float noise), on every track. The other checks look at
 * text; this one looks at time, so it catches what text cannot: a clip whose offset into the
 * recording moved with its text left alone (the right words over the wrong audio), a silence
 * that shortened its track instead of holding the time, a track nudged against the others.
 *
 * Exceptions, each declared:
 *   - Words the edit removed or silenced are exempt, and must be exactly the ones its rows name
 *     (a track `silence` / `cut` / `mute` lane whose band holds the word's middle). A word gone
 *     that no row names fails; so does a word a row names that still plays.
 *   - Words that start playing must lie in a row's `restore` band.
 *   - An edit that inserts time (a spread) declares it (`TimeShift`): `by` seconds inserted on
 *     EVERY track, each at its own point (a spread puts each track's insert in that track's own
 *     silence, so the points differ; outside the stretch between them every track has moved by
 *     the same amount). A kept word then moves by exactly the shifts inserted at or before it on
 *     its track. A shift missing on a track that plays audio fails.
 *
 * Which words: the recording's own alignment (immutable), placed through each track clip that
 * plays (audio, not blocked, gain above 0) by the word's middle, so a word straddling a cut
 * edge belongs to the side holding most of it. A word is identified by its recording, its
 * source start and end, and its occurrence on the track (a stretch played twice is two words).
 *
 * Pure: (before, after, rows, declared shifts) → violations. `descript fix-run` refuses a run
 * that violates it (lib/fst/fix-run.ts); the editor can call `checkTiming` on its own edits.
 */

import type { ResolvedProject, Tau } from "../types.js";
import type { ActionEntry } from "./resolved.js";
import { resolveAll } from "../coordinate-clock.js";
import { trackMeta } from "../audio/resolve-energy.js";

/** Time an edit declares it inserts: `by` seconds on every track, at `at[track ref]`
 *  (sequence time BEFORE the edit). */
export interface TimeShift {
  by: number;
  at: Record<string, number>;
  /** what declared it, for messages */
  label?: string;
}

export type TimingViolationKind = "moved" | "removed-unnamed" | "named-still-plays" | "appeared" | "shift-missing" | "track-gone";

export interface TimingViolation {
  kind: TimingViolationKind;
  /** the track's speaker name (or its media ref id) */
  track: string;
  word?: string;
  /** the word's sequence start before the edit (after, for `appeared`) */
  seq?: number;
  /** seconds the word moved beyond what was declared (`moved`) */
  by?: number;
}

export interface TimingCheck {
  ok: boolean;
  /** track words compared */
  checked: number;
  violations: TimingViolation[];
}

/** Sequence times equal within this (seconds): float noise of summed clip durations. */
export const TIMING_TOL = 1e-6;

interface Placed {
  key: string;
  word: string;
  refId: string;
  src0: number;
  src1: number;
  seq0: number;
  seq1: number;
}

interface TrackWords {
  name: string;
  words: Placed[];
  hasAudio: boolean;
}

type Word = { word?: string; startTime: number; endTime: number };

/** A recording's words sorted by their middle, cached per call. */
function wordsOf(p: ResolvedProject, refId: string, track: ResolvedProject["tracks"][number], cache: Map<string, Word[]>): Word[] {
  let ws = cache.get(refId);
  if (!ws) {
    const raw: Word[] = p.mediaRefById.get(refId)?.voiceover?.metadata?.alignment ?? (refId === track.mediaRef.id ? (track.alignment ?? []) : []);
    ws = raw.filter((w) => w.word && w.endTime >= w.startTime).sort((a, b) => a.startTime + a.endTime - (b.startTime + b.endTime));
    cache.set(refId, ws);
  }
  return ws;
}

/** First index whose middle is ≥ x. */
function lowerBound(ws: Word[], x: number): number {
  let lo = 0, hi = ws.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if ((ws[m].startTime + ws[m].endTime) / 2 < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

const plays = (t: Tau): boolean => (t.audioSegment?.gain ?? 1) > 0;

/** Every word each track plays, where and when, keyed by the track's media ref. */
export function trackWordPlacements(p: ResolvedProject): Map<string, TrackWords> {
  const out = new Map<string, TrackWords>();
  const cache = new Map<string, Word[]>();
  p.tracks.forEach((track, idx) => {
    const name = trackMeta(p, track, idx)?.name ?? track.scene.name ?? track.mediaRef.id;
    const words: Placed[] = [];
    const seen = new Map<string, number>();
    let hasAudio = false;
    for (const slot of resolveAll(track.scene.timeline?.superTau?.taus ?? [])) {
      if (slot.kind !== "audio" || !plays(slot.tau)) continue;
      hasAudio = true;
      const { seg } = slot;
      const ws = wordsOf(p, seg.refId, track, cache);
      for (let i = lowerBound(ws, seg.srcStart); i < ws.length; i++) {
        const w = ws[i];
        if ((w.startTime + w.endTime) / 2 >= seg.srcEnd) break;
        const base = `${seg.refId}|${w.startTime}|${w.endTime}`;
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        words.push({
          key: `${base}#${n}`,
          word: w.word ?? "",
          refId: seg.refId,
          src0: w.startTime,
          src1: w.endTime,
          seq0: seg.outStart + (w.startTime - seg.srcStart) / seg.speed,
          seq1: seg.outStart + (w.endTime - seg.srcStart) / seg.speed,
        });
      }
    }
    out.set(track.mediaRef.id, { name, words, hasAudio });
  });
  return out;
}

/** The bands each row names on a track recording, by kind. */
function namedBands(rows: ActionEntry[]): { removed: Map<string, [number, number][]>; restored: Map<string, [number, number][]> } {
  const removed = new Map<string, [number, number][]>();
  const restored = new Map<string, [number, number][]>();
  for (const r of rows) {
    for (const l of r.applied ?? []) {
      if (l.comp) continue; // a composition lane: track words are not its business
      const into = l.kind === "silence" || l.kind === "cut" || l.kind === "mute" ? removed : l.kind === "restore" ? restored : null;
      if (!into) continue;
      const list = into.get(l.refId) ?? [];
      for (const [a, b] of l.bands) list.push([a, b]);
      into.set(l.refId, list);
    }
  }
  return { removed, restored };
}

const inBand = (bands: [number, number][] | undefined, w: Placed): boolean => {
  const mid = (w.src0 + w.src1) / 2;
  return !!bands?.some(([a, b]) => mid >= a - TIMING_TOL && mid <= b + TIMING_TOL);
};

/**
 * Hold `after` to `before`: every kept word where it was (plus declared shifts), every word gone
 * named by `rows`, every word new restored by `rows`, every shift on every track.
 */
export function checkTiming(before: ResolvedProject, after: ResolvedProject, opts: { rows?: ActionEntry[]; shifts?: TimeShift[] } = {}): TimingCheck {
  const shifts = opts.shifts ?? [];
  const { removed, restored } = namedBands(opts.rows ?? []);
  const b = trackWordPlacements(before);
  const a = trackWordPlacements(after);
  const violations: TimingViolation[] = [];
  let checked = 0;
  for (const [ref, tb] of b) {
    for (const s of shifts) if (tb.hasAudio && s.at[ref] === undefined) violations.push({ kind: "shift-missing", track: tb.name, by: s.by });
    const ta = a.get(ref);
    if (!ta) {
      if (tb.words.length) violations.push({ kind: "track-gone", track: tb.name });
      continue;
    }
    const after = new Map(ta.words.map((w) => [w.key, w]));
    const was = new Set(tb.words.map((w) => w.key));
    const shiftAt = (t: number) => shifts.reduce((sum, s) => (s.at[ref] !== undefined && s.at[ref] <= t + TIMING_TOL ? sum + s.by : sum), 0);
    for (const w of tb.words) {
      checked++;
      const now = after.get(w.key);
      if (!now) {
        if (!inBand(removed.get(w.refId), w)) violations.push({ kind: "removed-unnamed", track: tb.name, word: w.word, seq: w.seq0 });
        continue;
      }
      if (inBand(removed.get(w.refId), w)) violations.push({ kind: "named-still-plays", track: tb.name, word: w.word, seq: w.seq0 });
      const want = shiftAt(w.seq0);
      const d0 = now.seq0 - w.seq0 - want;
      const d1 = now.seq1 - w.seq1 - want;
      if (Math.abs(d0) > TIMING_TOL || Math.abs(d1) > TIMING_TOL) violations.push({ kind: "moved", track: tb.name, word: w.word, seq: w.seq0, by: Math.abs(d0) >= Math.abs(d1) ? d0 : d1 });
    }
    for (const w of ta.words) {
      if (!was.has(w.key) && !inBand(restored.get(w.refId), w)) violations.push({ kind: "appeared", track: ta.name, word: w.word, seq: w.seq0 });
    }
  }
  for (const [ref, ta] of a) if (!b.has(ref) && ta.words.length) violations.push({ kind: "appeared", track: ta.name, word: ta.words[0].word, seq: ta.words[0].seq0 });
  return { ok: violations.length === 0, checked, violations };
}

/** The time shifts a run's rows declare: each spread row's `d` on both its tracks. A track
 *  the spread did not name has no insert point, so a project with a third track fails the
 *  check, as it should: that track would fall out of step. */
export function declaredShifts(project: ResolvedProject, rows: ActionEntry[]): TimeShift[] {
  const refOf = new Map<string, string>();
  project.tracks.forEach((t, idx) => {
    const n = trackMeta(project, t, idx)?.name;
    if (n) refOf.set(n.toLowerCase(), t.mediaRef.id);
  });
  const out: TimeShift[] = [];
  for (const r of rows) {
    const s = r.spread;
    if (!s) continue;
    const at: Record<string, number> = {};
    const f = refOf.get(s.first.toLowerCase());
    const g = refOf.get(s.second.toLowerCase());
    if (f) at[f] = s.pFirst;
    if (g) at[g] = s.pSecond;
    out.push({ by: s.d, at, label: r.op });
  }
  return out;
}

const clock = (t: number): string => {
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(2).padStart(5, "0")}`;
};

/** One violation in words: track, word, time, by how much. */
export function describeViolation(v: TimingViolation): string {
  const who = v.word !== undefined ? `${v.track} "${v.word}" at ${clock(v.seq ?? 0)}` : v.track;
  switch (v.kind) {
    case "moved":
      return `${who}: plays ${Math.abs(v.by ?? 0).toFixed(3)} s ${(v.by ?? 0) > 0 ? "later" : "earlier"} than it should`;
    case "removed-unnamed":
      return `${who}: no longer plays, and no row names it`;
    case "named-still-plays":
      return `${who}: a row says it was removed, but it still plays`;
    case "appeared":
      return `${who}: plays now and did not before, and no row restores it`;
    case "shift-missing":
      return `${who}: the ${(v.by ?? 0).toFixed(3)} s of time inserted on the other tracks was not inserted here`;
    case "track-gone":
      return `${who}: the track is gone`;
  }
}

/** The check in one line, naming the first `max` offending words. */
export function describeTiming(c: TimingCheck, max = 5): string {
  if (c.ok) return `timing: ok (${c.checked} track word(s) where they were)`;
  const n = c.violations.length;
  return `timing: ${n} word(s) off: ${c.violations.slice(0, max).map(describeViolation).join("; ")}${n > max ? `; and ${n - max} more` : ""}`;
}
