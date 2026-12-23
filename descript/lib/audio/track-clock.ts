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

import { identitySeg, isActiveAudioTau, outEnd, outOf, segAt, srcOf, toSource, trackSlots, compSegs, compose, type CompSeg, type Seg, type TrackSeg, AT_EDGE, SAME, holds, playsInstant } from "../coordinate-clock.js";
import { trackMeta } from "./resolve-energy.js";
import type { ResolvedProject, ResolvedTrack, Tau } from "../types.js";
import { between, earlier, playedLen, later, plus, type CompT, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import type { TrackName } from "../id-types.js";
import { asOneTimeline, type OneTimeline } from "../place.js";
import { twinGroups } from "../sequence-twins.js";

/** One track's own clock: the pieces of its recording its scene plays, gain-0 ones left out. */
export function trackClock(t: Pick<ResolvedTrack, "scene">): TrackSeg[] {
  return trackSlots(t.scene.timeline?.superTau?.taus ?? []).flatMap((slot) => (slot.kind === "audio" && (slot.tau.audioSegment?.gain ?? 1) > 0 ? [slot.seg] : []));
}

/** A clock is found by its track's name, so a name on tracks of two sequences would silently give one
 *  sequence's clock for the other's. Throws, saying what to do about it. Two tracks of ONE sequence can
 *  share a name (one speaker on two cameras). */
function refuseSharedName(project: ResolvedProject, name: TrackName, a: ResolvedTrack, b: ResolvedTrack): void {
  const [ofA, ofB] = [a, b].map((t) => project.sequences.filter((sq) => sq.tracks.includes(t)).map((sq) => sq.mediaRef.id));
  if (!ofA.length || !ofB.length || ofA.some((id) => ofB.includes(id))) return;
  // Twins (lib/sequence-twins.ts) are read within one of the two (resolveProject's `scope`).
  const twins = twinGroups(project.doc).some((g) => ofA.some((id) => g.includes(id)) && ofB.some((id) => g.includes(id)));
  throw new Error(
    twins
      ? `track clocks: two sequences over the same recordings both have a track "${name}" — resolve the project within one sequence (--sequence <name>) before reading track clocks`
      : `track clocks: two sequences with different recordings both have a speaker named "${name}", so a time on one cannot be told from a time on the other — rename the speaker in one of them in Descript (a narration's "Narrator", say)`,
  );
}

/** Per-track audible scene maps, keyed by track name (= `TrackEnergy.name`).
 *  A key present with an EMPTY array is a real clock (everything cut / silent) and
 *  maps every instant to null; an ABSENT key is corruption, not "no scene info" —
 *  see `requireClock`. A track that carries audio taus but resolves no `trackMeta`
 *  (no speaker) throws here rather than being silently dropped from the map: a
 *  dropped real track is exactly what displaced the guest ~10s in a real bug, because
 *  every consumer's `clocks.get(name)` then fell back to identity. So does a name that tracks of two
 *  sequences have. */
export function sceneClocks(project: ResolvedProject): Map<TrackName, TrackSeg[]> {
  const clocks = new Map<TrackName, TrackSeg[]>();
  const keyedBy = new Map<TrackName, ResolvedTrack>();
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
    const had = keyedBy.get(meta.name);
    if (had) refuseSharedName(project, meta.name, had, t);
    keyedBy.set(meta.name, t);
    clocks.set(meta.name, trackClock(t));
  });
  return clocks;
}

/** What a composition plays of each track's recording, keyed as `sceneClocks`: through the sequence a clip
 *  cites, or straight from a clip that cites the recording itself (the duplicate-audio comps). A clip plays
 *  the tracks of the sequence IT cites, so two sequences over the same recordings do not mix here, and a
 *  composition of both has every place each plays. One name on two recordings of two sequences throws. */
export function compClocks(project: ResolvedProject, comp: { taus: Tau[] }): OneTimeline<CompT> {
  const byRef = new Map<string, CompSeg[]>();
  for (const s of compSegs(comp.taus)) byRef.set(s.refId, [...(byRef.get(s.refId) ?? []), s]);
  const out = new Map<TrackName, Seg<CompT, TrackT>[]>();
  const keyedBy = new Map<TrackName, ResolvedTrack>();
  project.tracks.forEach((t, idx) => {
    const name = trackMeta(project, t, idx)?.name;
    if (!name) return;
    const other = keyedBy.get(name);
    if (other && other.mediaRef.id !== t.mediaRef.id) refuseSharedName(project, name, other, t);
    keyedBy.set(name, t);
    const direct = byRef.get(t.mediaRef.id) ?? [];
    const through = project.sequences.filter((sq) => sq.tracks.includes(t)).flatMap((sq) => byRef.get(sq.mediaRef.id) ?? []);
    const plays = [...compose<CompT, RefT, TrackT>(through, trackClock(t)), ...compose<CompT, RefT, TrackT>(direct, DIRECT_CLOCK)];
    // twins read unscoped: two tracks of one name, both of the same recording; it is direct for each
    const had = out.get(name) ?? [];
    out.set(name, [...had, ...plays].sort((a, b) => a.outStart - b.outStart));
  });
  return asOneTimeline(out);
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
export const DIRECT_CLOCK: TrackSeg[] = [identitySeg("", Infinity)];

export function requireClock(clocks: Map<TrackName, TrackSeg[]>, name: TrackName, where: string): TrackSeg[] {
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
export function seqToTrack(segs: readonly TrackSeg[], seqT: SeqT): TrackT | null {
  return toSource(segs, seqT)?.t ?? null;
}

/** Track time → sequence time (first occurrence if the material is
 *  reused); null if that source instant is cut from the track's scene.
 *  */
export function trackToSeq(segs: TrackSeg[], trackT: TrackT): SeqT | null {
  const s = segs.find((x) => playsInstant(x, trackT));
  return s ? outOf(s, trackT) : null;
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
export function seqWindowToSrc(segs: TrackSeg[], t0: SeqT, t1: SeqT): { s0: TrackT; s1: TrackT } | null {
  const mid = between(t0, t1);
  const seg = segAt(segs, mid);
  return seg ? windowInSeg(seg, t0, t1) : null;
}

/** The part of [t0, t1] that `seg` plays, on the track's clock; null when none is left. */
function windowInSeg(seg: TrackSeg, t0: SeqT, t1: SeqT): { s0: TrackT; s1: TrackT } | null {
  const s0 = later(seg.srcStart, srcOf(seg, t0)), s1 = earlier(seg.srcEnd, srcOf(seg, t1));
  return s1 > s0 ? { s0, s1 } : null;
}

/**
 * `seqWindowToSrc` for many windows over ONE clock that does not change between the calls (a
 * lint sampling every 10 ms of a composition: the linear seg search per sample was most of the
 * crosstalk rule). Returns exactly what `seqWindowToSrc(segs, t0, t1)` returns. With segs in
 * output order — outStart and outEnd each non-decreasing, as a scene's clock is — the first seg
 * with `mid < outEnd` is the only one that can pass the first test (every later one starts at
 * or after it), and the first seg with `mid - outStart < AT_EDGE` the only one that can pass the
 * second; both are found by binary search and then checked with the same expressions. A clock
 * not in that order (or with a NaN) keeps the plain search.
 */
export function seqWindowToSrcIndex(segs: TrackSeg[]): (t0: SeqT, t1: SeqT) => { s0: TrackT; s1: TrackT } | null {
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
  const pick = (mid: number): TrackSeg | undefined => {
    let lo = 0, hi = n; // first seg with mid < outEnd
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (mid < ends[m]) hi = m;
      else lo = m + 1;
    }
    if (lo < n && mid >= segs[lo].outStart - AT_EDGE && mid < outEnd(segs[lo])) return segs[lo];
    lo = 0; hi = n; // first seg with mid - outStart < AT_EDGE
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (mid - starts[m] < AT_EDGE) hi = m;
      else lo = m + 1;
    }
    return lo < n && Math.abs(mid - segs[lo].outStart) < AT_EDGE ? segs[lo] : undefined;
  };
  return (t0, t1) => {
    const mid = between(t0, t1);
    const seg = pick(mid);
    return seg ? windowInSeg(seg, t0, t1) : null;
  };
}

/** Raw source span → sequence span. Requires both endpoints inside ONE scene
 *  seg (a span whose material is partially cut or split at the track level has
 *  no contiguous sequence image) — null otherwise. */
export function srcSpanToSeq(
  segs: TrackSeg[],
  s0: TrackT,
  s1: TrackT,
): { s0: SeqT; s1: SeqT } | null {
  for (const s of segs) {
    if (s0 >= s.srcStart - AT_EDGE && s1 <= s.srcEnd + AT_EDGE) {
      return {
        s0: outOf(s, s0),
        s1: earlier(outEnd(s), outOf(s, s1)),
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
export function seqSpanToTrack(segs: TrackSeg[], s0: SeqT, s1: SeqT): { t0: TrackT; t1: TrackT } | null {
  let t0: TrackT | null = null;
  let t1: TrackT | null = null;
  for (const s of segs) {
    const end = outEnd(s);
    if (end <= s0 + SAME || s.outStart >= s1 - SAME) {
      // a zero-length span exactly on a playing instant still maps
      if (!(s1 - s0 < SAME && holds(s.outStart, end, s0, AT_EDGE))) continue;
    }
    const a = srcOf(s, later(s0, s.outStart));
    const b = srcOf(s, earlier(s1, end));
    if (t0 == null) t0 = a;
    t1 = b;
  }
  return t0 == null || t1 == null ? null : { t0, t1 };
}

/** `seqSpanToTrack`, for a span that is KNOWN to play on the track (it was found by reading
 *  the track's audio there). Throws rather than hand back a guess. */
export function requireSeqSpanToTrack(segs: TrackSeg[], s0: SeqT, s1: SeqT, where: string): { t0: TrackT; t1: TrackT } {
  const span = seqSpanToTrack(segs, s0, s1);
  if (!span) throw new Error(`${where}: nothing of sequence ${s0.toFixed(2)}–${s1.toFixed(2)}s plays on this track (spacer or cut material) — refusing to guess a track time`);
  return span;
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
export function spansAsPlayedOn(from: TrackSeg[], to: TrackSeg[], spans: { s: TrackT; e: TrackT }[]): { s: TrackT; e: TrackT }[] {
  const out: { s: TrackT; e: TrackT }[] = [];
  const bySrc = [...from].sort((a, b) => a.srcStart - b.srcStart);
  let k = 0;
  for (const sp of spans) {
    while (k > 0 && bySrc[k - 1].srcEnd > sp.s) k--; // a reused stretch: step back
    while (k < bySrc.length && bySrc[k].srcEnd <= sp.s) k++;
    for (let j = k; j < bySrc.length && bySrc[j].srcStart < sp.e; j++) {
      const g = bySrc[j];
      const a = later(sp.s, g.srcStart);
      const b = earlier(sp.e, g.srcEnd);
      if (b <= a) continue;
      const on = seqSpanToTrack(to, outOf(g, a), outOf(g, b));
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
export function rmsAsPlayedOn(from: TrackSeg[], to: TrackSeg[], rms: Float64Array, hz: number, length: number): Float64Array {
  const out = new Float64Array(length);
  const a = [...to].sort((x, y) => x.outStart - y.outStart);
  const b = [...from].sort((x, y) => x.outStart - y.outStart);
  let k = 0;
  for (const g of a) {
    const gEnd = outEnd(g);
    while (k < b.length && outEnd(b[k]) <= g.outStart) k++;
    for (let m = k; m < b.length && b[m].outStart < gEnd; m++) {
      const h = b[m];
      const q0 = later(g.outStart, h.outStart);
      const q1 = earlier(gEnd, outEnd(h));
      if (q1 <= q0) continue;
      const i0 = Math.max(0, Math.ceil(srcOf(g, q0) * hz - 1e-9));
      const i1 = Math.min(length, Math.ceil(srcOf(g, q1) * hz - 1e-9));
      for (let i = i0; i < i1; i++) {
        const j = Math.floor(srcOf(h, plus(g.outStart, playedLen(i / hz - g.srcStart, g.speed))) * hz + 1e-9);
        if (j >= 0 && j < rms.length) out[i] = rms[j];
      }
    }
  }
  return out;
}

