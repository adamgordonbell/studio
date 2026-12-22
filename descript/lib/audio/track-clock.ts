/**
 * track-clock.ts — sequence-clock ↔ track-source-clock translation, per track.
 *
 * Comp clips carry SEQUENCE-timeline offsets; per-track data (raw WAV RMS,
 * `.labels/` word anchors, track-level `formattedWords`) lives on each track's
 * RAW SOURCE clock. The two clocks coincide only while a track's scene is an
 * identity layout (audio at offset 0, cuts as length-preserving spacers). Any
 * real edit — a shifted clip, a non-preserving cut, a sped span — makes them
 * diverge, and editing only adds divergence over time. Every consumer that
 * mixes the two MUST translate through the track's scene, never assume
 * identity (the tau-crosstalk 134:29 false positive was exactly that
 * assumption: RMS read at a sequence time, spacer missed entirely).
 *
 * One map per track: the scene's audible play-instructions (`coordinate-clock`
 * `resolve()` shape — the same math playback uses), gain-0 taus excluded so a
 * redact-silenced span reads as "not playing" in both directions. Keyed by the
 * `trackMeta` name, matching `TrackEnergy.name`.
 */

import { isActiveAudioTau, resolveAll, toSource, outEnd, type Seg } from "../coordinate-clock.js";
import { trackMeta } from "./resolve-energy.js";
import type { ResolvedProject, ResolvedTrack } from "../types.js";
import { asSeq, asTrack, plus, type CompT, type SeqT, type TrackT } from "../clock-types.js";
import type { TrackName } from "../id-types.js";
import { twinGroups } from "../sequence-twins.js";

const EPS = 0.001;

/** One track's own clock: the pieces of its recording its scene plays, gain-0 ones left out. */
export function trackClock(t: Pick<ResolvedTrack, "scene">): Seg[] {
  return resolveAll(t.scene.timeline?.superTau?.taus ?? []).flatMap((slot) => (slot.kind === "audio" && (slot.tau.audioSegment?.gain ?? 1) > 0 ? [slot.seg] : []));
}

/** Per-track audible scene maps, keyed by track name (= `TrackEnergy.name`).
 *  A key present with an EMPTY array is a real clock (everything cut / silent) and
 *  maps every instant to null; an ABSENT key is corruption, not "no scene info" —
 *  see `requireClock`. A track that carries audio taus but resolves no `trackMeta`
 *  (no speaker) throws here rather than being silently dropped from the map: a
 *  dropped real track is exactly what displaced the guest ~10s in a real bug, because
 *  every consumer's `clocks.get(name)` then fell back to identity. */
export function sceneClocks(project: ResolvedProject): Map<TrackName, Seg[]> {
  const clocks = new Map<TrackName, Seg[]>();
  // Two sequences over the same recordings (lib/sequence-twins.ts) have tracks with the same
  // names; keyed by name, one twin's clock would silently stand for the other's. Such a project
  // is read within one sequence (resolveProject's `scope`); unscoped, refuse.
  const twinOf = new Map<string, { group: number; seq: string }>(); // track scene id → its twin group and sequence
  twinGroups(project.doc).forEach((g, group) => {
    for (const sq of project.sequences) if (g.includes(sq.mediaRef.id)) for (const tr of sq.tracks) twinOf.set(tr.scene.id, { group, seq: sq.mediaRef.id });
  });
  const keyedBy = new Map<TrackName, string>(); // name → the scene id that set it
  project.tracks.forEach((t, idx) => {
    const taus = t.scene.timeline?.superTau?.taus ?? [];
    const meta = trackMeta(project, t, idx);
    if (!meta) {
      // A track playing real audio is a speaker track we MUST be able to key. If
      // trackMeta can't name it, it would be absent from the map and every
      // consumer would silently identity-map (displacing its audio/words to raw
      // source time). Refuse to build a map that omits it. A track with no audio
      // (empty / all-spacer scene) has nothing to look up — skip it quietly.
      const hasAudio = taus.some(isActiveAudioTau);
      if (hasAudio) {
        const name = t.scene.name ?? t.mediaRef.name ?? t.mediaRef.id;
        throw new Error(
          `sceneClocks: track "${name}" has audio taus but no resolvable speaker (trackMeta null) — refusing to build a clock map that omits it (consumers would fall back to identity and displace its audio/words to raw source time)`,
        );
      }
      return;
    }
    const prev = keyedBy.get(meta.name);
    const was = prev === undefined ? undefined : twinOf.get(prev);
    const now = twinOf.get(t.scene.id);
    if (was && now && was.group === now.group && was.seq !== now.seq) {
      throw new Error(
        `sceneClocks: two sequences over the same recordings both have a track "${meta.name}" — resolve the project within one sequence (--sequence <name>) before reading track clocks`,
      );
    }
    keyedBy.set(meta.name, t.scene.id);
    clocks.set(meta.name, trackClock(t));
  });
  return clocks;
}

/** Look up a track's scene clock, REQUIRING the key to exist. An absent key means
 *  the track never made it into `sceneClocks` — a `trackMeta`/voiceMap mismatch, or a
 *  name the caller derived differently — so the math functions below would take their
 *  `undefined → identity` branch and displace that track's audio / words / labels to
 *  raw source time (the guest-displacement bug). Fail loudly instead of linting
 *  off displaced data. A present-but-empty clock (`[]`, everything cut) is valid and
 *  returned as-is. Call sites that DELIBERATELY want identity (a comp on per-track
 *  refs, already on the track clock) must NOT call this — they pass DIRECT_CLOCK. */
/** The clock to use when a clip cites a track's media directly instead of the sequence (the
 *  duplicate-audio comps): its offsets already are track time, so every conversion through
 *  this is the identity. The conversions below take a clock and nothing else — there is no
 *  "no clock, so assume the same number" path, because that is the guess that displaced a
 *  whole track on a real episode. A caller that means identity says so with this. */
export const DIRECT_CLOCK: Seg[] = [{ outStart: 0, refId: "", srcStart: 0, srcEnd: Infinity, speed: 1 }];

export function requireClock(clocks: Map<TrackName, Seg[]>, name: TrackName, where: string): Seg[] {
  const segs = clocks.get(name);
  if (!segs) {
    const known = [...clocks.keys()].join(", ") || "(none)";
    throw new Error(
      `${where}: track "${name}" has no scene clock — refusing the identity fallback (its audio/words/labels would be displaced to raw source time). Known track clocks: ${known}`,
    );
  }
  return segs;
}

/** Sequence time → this track's TRACK time; null where the track plays nothing
 *  (spacer / cut / gain 0).
 *
 *  Null is an answer. Never write `seqToTrack(..) ?? seqT`: that hands back a sequence
 *  time where a track time is expected (docs/coordinate-system.md, the Rule). */
export function seqToTrack(segs: Seg[], seqT: SeqT): TrackT | null {
  const m = toSource(segs, seqT);
  return m ? asTrack(m.t) : null;
}

/** Track time → sequence time (first occurrence if the material is
 *  reused); null if that source instant is cut from the track's scene.
 *  */
export function trackToSeq(segs: Seg[], trackT: TrackT): SeqT | null {
  for (const s of segs) {
    if (trackT >= s.srcStart - EPS && trackT < s.srcEnd - EPS) {
      return asSeq(s.outStart + (trackT - s.srcStart) / s.speed);
    }
  }
  return null;
}

/** Sequence-clock window [t0,t1] → the PLAYED portion of it on this track's raw
 *  clock, clamped to the scene seg containing the window's center. Null when the
 *  center isn't playing, or nothing of the window survives the clamp.
 *
 *  This is the correct shape for energy reads around a point: mapping only the
 *  center and reading raw RMS over center±w leaks into material the scene does
 *  NOT play. At a redact gap's exact endpoints the center still maps (to the
 *  neighbouring seg's edge) while most of the window lies inside the silenced
 *  span — whose RAW audio is unchanged and loud. tau-crosstalk read two such
 *  phantom "voiced" samples at a gap's two edges and its hole-merge bridged
 *  them back into the very span the redact had just silenced. */
export function seqWindowToSrc(segs: Seg[], t0: SeqT, t1: SeqT): { s0: TrackT; s1: TrackT } | null {
  const mid = (t0 + t1) / 2;
  const seg = segs.find((s) => mid >= s.outStart - EPS && mid < outEnd(s)) ?? segs.find((s) => Math.abs(mid - s.outStart) < EPS);
  if (!seg) return null;
  const st = seg.srcStart + (mid - seg.outStart) * seg.speed;
  const s0 = Math.max(seg.srcStart, st - (mid - t0) * seg.speed);
  const s1 = Math.min(seg.srcEnd, st + (t1 - mid) * seg.speed);
  return s1 > s0 ? { s0: asTrack(s0), s1: asTrack(s1) } : null;
}

/**
 * `seqWindowToSrc` for many windows over ONE clock that does not change between the calls (a
 * lint sampling every 10 ms of a composition: the linear seg search per sample was most of the
 * crosstalk rule). Returns exactly what `seqWindowToSrc(segs, t0, t1)` returns. With segs in
 * output order — outStart and outEnd each non-decreasing, as a scene's clock is — the first seg
 * with `mid < outEnd` is the only one that can pass the first test (every later one starts at
 * or after it), and the first seg with `mid - outStart < EPS` the only one that can pass the
 * second; both are found by binary search and then checked with the same expressions. A clock
 * not in that order (or with a NaN) keeps the plain search.
 */
export function seqWindowToSrcIndex(segs: Seg[]): (t0: SeqT, t1: SeqT) => { s0: TrackT; s1: TrackT } | null {
  const n = segs.length;
  const starts = new Float64Array(n);
  const ends = new Float64Array(n);
  let ordered = true;
  for (let i = 0; i < n; i++) {
    starts[i] = segs[i].outStart;
    ends[i] = outEnd(segs[i]);
    if (Number.isNaN(starts[i]) || Number.isNaN(ends[i]) || (i > 0 && (starts[i] < starts[i - 1] || ends[i] < ends[i - 1]))) ordered = false;
  }
  if (!ordered) return (t0, t1) => seqWindowToSrc(segs, t0, t1);
  const pick = (mid: number): Seg | undefined => {
    let lo = 0, hi = n; // first seg with mid < outEnd
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (mid < ends[m]) hi = m;
      else lo = m + 1;
    }
    if (lo < n && mid >= segs[lo].outStart - EPS && mid < outEnd(segs[lo])) return segs[lo];
    lo = 0; hi = n; // first seg with mid - outStart < EPS
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (mid - starts[m] < EPS) hi = m;
      else lo = m + 1;
    }
    return lo < n && Math.abs(mid - segs[lo].outStart) < EPS ? segs[lo] : undefined;
  };
  return (t0, t1) => {
    const mid = (t0 + t1) / 2;
    const seg = pick(mid);
    if (!seg) return null;
    const st = seg.srcStart + (mid - seg.outStart) * seg.speed;
    const s0 = Math.max(seg.srcStart, st - (mid - t0) * seg.speed);
    const s1 = Math.min(seg.srcEnd, st + (t1 - mid) * seg.speed);
    return s1 > s0 ? { s0: asTrack(s0), s1: asTrack(s1) } : null;
  };
}

/** Raw source span → sequence span. Requires both endpoints inside ONE scene
 *  seg (a span whose material is partially cut or split at the track level has
 *  no contiguous sequence image) — null otherwise. */
export function srcSpanToSeq(
  segs: Seg[],
  s0: TrackT,
  s1: TrackT,
): { s0: SeqT; s1: SeqT } | null {
  for (const s of segs) {
    if (s0 >= s.srcStart - EPS && s1 <= s.srcEnd + EPS) {
      return {
        s0: asSeq(s.outStart + (s0 - s.srcStart) / s.speed),
        s1: asSeq(Math.min(outEnd(s), s.outStart + (s1 - s.srcStart) / s.speed)),
      };
    }
  }
  return null;
}

/** A SEQUENCE span → the part of it this track plays, on the track's own clock: from the
 *  first instant at/after `s0` the track is playing to the last instant at/before `s1`.
 *  Null when the track plays nothing in the span.
 *
 *  This is the one way to take a sequence span onto a track. An end that sits in a spacer
 *  or in cut material steps INWARD; it is never replaced by the sequence value (the
 *  `seqToTrack(..) ?? seqT` pattern this retired was right only while the two clocks were
 *  equal). */
export function seqSpanToTrack(segs: Seg[], s0: SeqT, s1: SeqT): { t0: TrackT; t1: TrackT } | null {
  let t0: number | null = null;
  let t1: number | null = null;
  for (const s of segs) {
    const end = outEnd(s);
    if (end <= s0 + 1e-9 || s.outStart >= s1 - 1e-9) {
      // a zero-length span exactly on a playing instant still maps
      if (!(s1 - s0 < 1e-9 && s0 >= s.outStart - EPS && s0 < end - EPS)) continue;
    }
    const a = s.srcStart + (Math.max(s0, s.outStart) - s.outStart) * s.speed;
    const b = s.srcStart + (Math.min(s1, end) - s.outStart) * s.speed;
    if (t0 == null) t0 = a;
    t1 = b;
  }
  return t0 == null || t1 == null ? null : { t0: asTrack(t0), t1: asTrack(t1) };
}

/** `seqSpanToTrack`, for a span that is KNOWN to play on the track (it was found by reading
 *  the track's audio there). Throws rather than hand back a guess. */
export function requireSeqSpanToTrack(segs: Seg[], s0: SeqT, s1: SeqT, where: string): { t0: TrackT; t1: TrackT } {
  const span = seqSpanToTrack(segs, s0, s1);
  if (!span) throw new Error(`${where}: nothing of sequence ${s0.toFixed(2)}–${s1.toFixed(2)}s plays on this track (spacer or cut material) — refusing to guess a track time`);
  return span;
}

/** The outward probe offsets rawSpanToComp tries, in order: the span itself, then just
 *  before/after, then wider — landing NEAR a silenced gap when the exact point doesn't map. */
const RAW_PROBE = [0, -0.25, 0.25, -1, 1, -3, 3] as const;

/**
 * A raw/source span → composition time (spread-proof), for the history/jump feed. Maps the
 * source point through the track's scene clock to sequence time (`trackToSeq`), then hands it to
 * the injected `seqToComp` (comp-clock lives in coordinate-clock.ts — kept as a callback so
 * this module doesn't depend on it). Silenced spans don't map (their source plays nowhere),
 * so it probes OUTWARD from `[r0,r1]` — before it, after it, then wider — landing near the gap
 * (its edge is where the listener wants to be). `null` if nothing on `name`'s clock maps.
 * The single home for the inline `rawJump` that lived in cli/fst-serve.ts (/history).
 */
export function rawSpanToComp(
  clocks: Map<TrackName, Seg[]>,
  name: TrackName,
  seqToComp: (seqT: SeqT) => CompT | null,
  r0: TrackT,
  r1: TrackT = r0,
): CompT | null {
  const segs = clocks.get(name);
  if (!segs) return null;
  for (const off of RAW_PROBE) {
    const t = off <= 0 ? plus(r0, off) : plus(r1, off); // ≤0 probes from the start, >0 from the end
    const m = trackToSeq(segs, t);
    if (m != null) {
      const ct = seqToComp(m);
      if (ct != null) return ct;
    }
  }
  return null;
}

/** Which tracks a composition clip may be judged against, keyed by the clip's mediaRefId.
 *  Each sequence has its OWN clock: a comp clip's offset is a time on the sequence it plays
 *  from, and only that sequence's tracks can be read at it. A comp that plays from two
 *  sequences (e.g. interview "Host and Guest" + solo "Narration") otherwise compares
 *  a narration clip against interview tracks at the same seconds — unrelated audio on another
 *  clock — and calls the narrator's own words "bleed".
 *
 *  - a sequence's combined ref → the names of that sequence's tracks;
 *  - a track's own source ref (the duplicate-audio exception, already on that track's clock)
 *    → the tracks of every sequence containing it, plus itself.
 *  Names are `trackMeta` names (= `TrackEnergy.name`, the `sceneClocks` key). A ref absent
 *  from the map is unknown — callers keep their old all-tracks behaviour there. On a
 *  single-sequence project every ref maps to that sequence's tracks: no change. */
export function trackNamesByRef(project: ResolvedProject): Map<string, Set<TrackName>> {
  const nameOf = new Map<ResolvedProject["tracks"][number], TrackName>();
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (meta) nameOf.set(t, meta.name);
  });
  const out = new Map<string, Set<TrackName>>();
  const add = (ref: string, name: TrackName | undefined) => {
    if (!name) return;
    const s = out.get(ref) ?? new Set<TrackName>();
    s.add(name);
    out.set(ref, s);
  };
  for (const sq of project.sequences) {
    for (const t of sq.tracks) add(sq.mediaRef.id, nameOf.get(t));
    for (const t of sq.tracks) for (const u of sq.tracks) add(t.mediaRef.id, nameOf.get(u));
  }
  for (const t of project.tracks) add(t.mediaRef.id, nameOf.get(t));
  return out;
}

/**
 * Spans of one track, as they play against another: for each span of `from`'s own clock, the
 * stretch of `to`'s own clock that is heard at the same moments. This is the only sound way
 * to ask "is B talking while A says this": the two recordings line up instant-for-instant
 * only until an edit moves one of them (a spread puts a spacer on each track at a different
 * place, so between the two the speakers are offset by its width). A span, or the part of
 * one, that `from` does not play — or that falls where `to` plays nothing — is dropped.
 * `spans` must be sorted by start; the result is too.
 */
export function spansAsPlayedOn(from: Seg[], to: Seg[], spans: { s: TrackT; e: TrackT }[]): { s: TrackT; e: TrackT }[] {
  const out: { s: TrackT; e: TrackT }[] = [];
  const bySrc = [...from].sort((a, b) => a.srcStart - b.srcStart);
  let k = 0;
  for (const sp of spans) {
    while (k > 0 && bySrc[k - 1].srcEnd > sp.s) k--; // a reused stretch: step back
    while (k < bySrc.length && bySrc[k].srcEnd <= sp.s) k++;
    for (let j = k; j < bySrc.length && bySrc[j].srcStart < sp.e; j++) {
      const g = bySrc[j];
      const a = Math.max(sp.s, g.srcStart);
      const b = Math.min(sp.e, g.srcEnd);
      if (b <= a) continue;
      const on = seqSpanToTrack(to, asSeq(g.outStart + (a - g.srcStart) / g.speed), asSeq(g.outStart + (b - g.srcStart) / g.speed));
      if (on && on.t1 > on.t0) out.push({ s: on.t0, e: on.t1 });
    }
  }
  return out.sort((x, y) => x.s - y.s);
}

/**
 * One track's level, re-indexed onto ANOTHER track's clock: sample i of the result is what
 * `from` plays at the moment `to` plays its own sample i (0 where either plays nothing).
 * Two speakers can only be compared sample for sample after this — once a spread has offset
 * them, the same index in the two recordings is no longer the same moment of the episode.
 */
export function rmsAsPlayedOn(from: Seg[], to: Seg[], rms: Float64Array, hz: number, length: number): Float64Array {
  const out = new Float64Array(length);
  const a = [...to].sort((x, y) => x.outStart - y.outStart);
  const b = [...from].sort((x, y) => x.outStart - y.outStart);
  let k = 0;
  for (const g of a) {
    const gEnd = outEnd(g);
    while (k < b.length && outEnd(b[k]) <= g.outStart) k++;
    for (let m = k; m < b.length && b[m].outStart < gEnd; m++) {
      const h = b[m];
      const q0 = Math.max(g.outStart, h.outStart);
      const q1 = Math.min(gEnd, outEnd(h));
      if (q1 <= q0) continue;
      const i0 = Math.max(0, Math.ceil((g.srcStart + (q0 - g.outStart) * g.speed) * hz - 1e-9));
      const i1 = Math.min(length, Math.ceil((g.srcStart + (q1 - g.outStart) * g.speed) * hz - 1e-9));
      for (let i = i0; i < i1; i++) {
        const seq = g.outStart + (i / hz - g.srcStart) / g.speed;
        const j = Math.floor((h.srcStart + (seq - h.outStart) * h.speed) * hz + 1e-9);
        if (j >= 0 && j < rms.length) out[i] = rms[j];
      }
    }
  }
  return out;
}

