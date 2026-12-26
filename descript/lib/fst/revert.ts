/**
 * fst/revert.ts — per-entry unresolve (edit-history slice 3): compute the compensating
 * `applyEdits` batch that reverts one recorded action, or the reason it can't.
 *
 * Selective revert is a COMPENSATING EDIT, not a history rewind (the git model: revert =
 * new commit). This module is the design's "one function": the guard IS the compute —
 * the ↩ button greys on the returned reason, clicking applies the batch it already
 * computed, so guard-vs-apply drift is impossible by construction.
 *
 * Verbs are demand-driven. Today: `silence` lanes (redact-family — replace the recorded
 * span's slice of the gain:0 spacer with the audio it displaced; length-preserving, so
 * the group stays aligned exactly as redact left it). All inverses are ordinary
 * `replaceTau` specs through the normal edit engine — never hand-built taus (post-
 * incident minting rules). Multi-lane atomicity: EVERY recorded lane must pass, and the
 * batch restores all of them together, or nothing — a single-lane revert manufactures
 * exactly the lane-drift corruption class of the 2026-07-17 incident.
 */

import { partsFault } from "../store/swap-parts.js";
import { wordKeys } from "../word-key.js";
import { between, later, playedLen, plus, earlier, refAsSeq, type RefT, type TrackT } from "../clock-types.js";
import type { AlignmentWord, ResolvedProject, Tau, TrackTau } from "../types.js";
import { isAudioTau } from "../types.js";
import type { Edit, TauSpec, StoredAround, StoredTrailing } from "../store/types.js";
import { wordsInSpan } from "../word-slice.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import { renderFormattedWords } from "../text/formatted-word.js";
import { MIN_TRIM_DUR, buildTrackRedactBatchEdits, buildCompCutBatchEdits } from "./edits.js";
import type { ActionEntry } from "./resolved.js";
import { endInSequence, type AppliedLane, type Band, type CompCutLane, type CompRestoreLane, type CompUnmuteLane, type TrackSilenceLane } from "./action-log.js";
import { laneComp, laneTrack } from "./lane-home.js";
import { spanNow, type Edge, type TrackEnds } from "./track-ends.js";
import { reversalOf } from "./resolved.js";
import { computeSpreadRevertEdits, spreadEditsFromPlan } from "../spread-edits.js";
import { sceneClocks } from "../audio/track-clock.js";
import { holdsSpan, renderedDuration, SAME, type TrackSeg } from "../coordinate-clock.js";
import { recordedUnder, silencedIn } from "./removed-spans.js";
import { spacerSpec } from "../spacer.js";
import { isBlank } from "../text-of-clip.js";
import { fadesGivenBack, keptByPieces, pieceOf } from "../clip-piece.js";
import { effectsOfPiece, hasEffectsOf, withIdsOf } from "../clip-effects.js";
import { sequencesWithTrack } from "../track-sequences.js";
import { trackById, type TrackName } from "../id-types.js";

export type RevertPlan = { ok: true; edits: Edit[] } | { ok: false; reason: string };

/** Band-edge tolerance (s): above float noise, far below MIN_TRIM_DUR. */
const EPS = 5e-3;

/**
 * Compute the compensating batch for one recorded action against the LIVE project.
 * Never precomputed/stored — the doc can change through paths the log never sees
 * (external CRDT commits, merges, a repair CLI); a stale stored inverse applied blind
 * is a corruption vector.
 *
 * THE ONE EXCEPTION is `entry.inverse` (routed below), and it is narrow on purpose. An
 * inverse may be stored only when it addresses something STABLE and carries NO TAU
 * GEOMETRY — an effects list keyed by `sceneId`, a composition keyed by name. Those two
 * properties are what make staleness impossible rather than merely unlikely: there is no
 * span for a later edit to shift, and the address survives any amount of tau surgery. An
 * op whose inverse mentions an offset, a duration, a band or a tau id does NOT qualify,
 * however convenient it looks — it goes through `applied` and is recomputed here against
 * the live document. Scrutinize the next op that wants this field against both properties.
 */
export function computeRevert(project: ResolvedProject, entry: ActionEntry): RevertPlan {
  const how = reversalOf(entry);
  switch (how.by) {
    case "none":
      return { ok: false, reason: how.reason };
    // The inverse is recomputed against the live doc: pull the injected silence, un-renumber comp refs,
    // shrink + rebuild.
    case "spread": {
      const r = computeSpreadRevertEdits(project, how.plan);
      return "reason" in r ? { ok: false, reason: r.reason } : { ok: true, edits: r.edits };
    }
    case "respread": {
      const r = spreadEditsFromPlan(project, how.plan);
      return "reason" in r ? { ok: false, reason: r.reason } : { ok: true, edits: r.edits };
    }
    // These are ordinary Edits and go through the same appliers as everything else; nothing here
    // hand-builds a document node.
    case "edits": {
      const moved = how.edits.flatMap((e) => (e.type === "swapParts" ? partsFault(project.doc, e.parts) ?? [] : [])).at(0);
      return moved === undefined ? { ok: true, edits: how.edits } : { ok: false, reason: moved };
    }
    case "lanes":
      return revertLanes(project, how.lanes);
  }
}

function revertLanes(project: ResolvedProject, recorded: readonly AppliedLane[]): RevertPlan {
  const edits: Edit[] = [];
  const touchedTracks = new Set<string>();
  // Re-project each source-anchored lane onto the CURRENT sequence before locating it,
  // so a length-changing edit (a spread) landing before it since it was recorded
  // doesn't strand its stored sequence coordinates. Clocks built once, only if needed.
  let clocks: Clocks | null = null, lost = false, moved = false;
  const lanes = recorded.map((l) => {
    if (l.track !== undefined || l.kind === "silence" || (!l.src && !l.ends)) return l;
    const now = whereLaneIs(l, (clocks ??= sceneClocks(project)));
    if (!now) lost = true;
    else if (now.bands.some((b, k) => Math.abs(b[0] - l.bands[k][0]) > SAME || Math.abs(b[1] - l.bands[k][1]) > SAME)) moved = true;
    return now ?? l;
  });
  // A layer that went with the last clip comes back as it was recorded: with its own audio, that must still be there.
  const layers = lanes.flatMap((l) => (l.track === undefined && l.kind === "cut" && l.wentWith?.pinScenes) || []).flatMap(({ was }) => was.timeline.superTau.taus.filter(isAudioTau));
  if (layers.some(({ audioSegment: a, text }) => project.sequences.some((sq) => sq.mediaRef.id === a.mediaRefId) && (moved || saidNow(project, a.mediaRefId, a, text.string) !== text.string))) {
    return { ok: false, reason: "a layer that went with it plays audio that later edits moved or silenced — use undo" };
  }
  if (lost) return { ok: false, reason: "later edits changed the tracks right at its edge, so where it is now can't be told — use undo" };

  // PASS 1 — the flag lanes, resolved against the LIVE doc into per-tau requests. They run
  // first because they are the only lanes that DON'T emit their own edit up front: a mute
  // band and a collateral gap band from the same strike routinely land on the same live tau
  // (the gap after a struck run is hosted by the struck clip itself), and two replaceTaus on
  // one tau cannot both land — the failure that produced blocker 1. So the flip is expressed
  // as a request, folded into whatever geometry edit the other lanes build for that tau, and
  // emitted on its own only for taus nobody else touches.
  const flagPlan = planFlagFlips(project, lanes.filter((l) => l.kind === "mute" || l.kind === "unmute"));
  if ("reason" in flagPlan) return { ok: false, reason: flagPlan.reason };

  // the stored trailing the silence lanes recorded, for the rebuild to put back
  const pins: { track: string; p: StoredTrailing }[] = [];
  const arounds: { track: string; a: StoredAround }[] = [];
  const silences = lanes.filter((l): l is TrackSilenceLane => l.kind === "silence" && l.track !== undefined);
  // Clips taken side by side go back in their order, each before the first one left, whatever order they went in.
  const behind = (l: AppliedLane): number => (l.kind === "cut" && l.track === undefined ? l.ahead?.length ?? 0 : 0);
  const inOrder = [...withRestoresMerged(lanes)].sort((a, b) => behind(b) - behind(a));
  for (const lane of inOrder) {
    if (lane.kind === "mute" || lane.kind === "unmute") continue; // pass 1
    if (lane.kind === "cut") {
      if (lane.track !== undefined) return { ok: false, reason: `a cut made on the track "${lane.track}" can't be taken back from History — use undo` };
      const r = revertCutLane(project, lane, flagPlan);
      if ("reason" in r) return { ok: false, reason: r.reason };
      edits.push(...r.edits);
      continue; // comp-level: no sequence rebuild (matches buildFillerCutEdit)
    }
    if (lane.kind === "restore") {
      const r = revertRestoreLane(project, lane);
      if ("reason" in r) return { ok: false, reason: r.reason };
      edits.push(...r.edits);
      if (r.trackMediaRefId) touchedTracks.add(r.trackMediaRefId);
      continue;
    }
    if (lane.track === undefined) return { ok: false, reason: `a silence made in the composition "${lane.comp ?? "?"}" can't be taken back from History — use undo` };
    const alike = silences.filter((l) => l.track === lane.track && l.refId === lane.refId);
    const r = revertSilences(project, alike);
    if ("reason" in r) return { ok: false, reason: r.reason };
    if (alike[0] === lane) edits.push(...r.edits);
    touchedTracks.add(r.trackMediaRefId);
    for (const p of lane.storedTrailing ?? []) pins.push({ track: r.trackMediaRefId, p });
  }
  for (const l of lanes) {
    if (l.track === undefined || !l.storedAround) continue;
    const track = laneTrack(project, l)?.mediaRef.id;
    if (track) arounds.push({ track, a: l.storedAround });
  }
  // PASS 3 — stamp the requested flags onto the batch: fold each into the geometry edit that
  // already addresses its tau, and mint a bare flip for the rest.
  const stamped = stampFlagFlips(edits, flagPlan);
  if ("reason" in stamped) return { ok: false, reason: stamped.reason };
  const out = stamped.edits;
  // One alignment rebuild per affected sequence, after all lane replaces (the standard
  // batch assembly — same shape as buildTrackRedactBatchEdits).
  for (const seq of sequencesWithTrack(project, touchedTracks)) {
    const mine = new Set<string>(seq.tracks.map((tr) => tr.mediaRef.id));
    const storedTrailing = pins.filter((x) => mine.has(x.track)).map((x) => x.p);
    const storedAround = arounds.filter((x) => mine.has(x.track)).map((x) => x.a);
    out.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id, ...(storedTrailing.length ? { storedTrailing } : {}), ...(storedAround.length ? { storedAround } : {}) });
  }
  return { ok: true, edits: out };
}

// ─── mute / unmute (apply-strikes) ───────────────────────────────────────────

/**
 * One live tau whose `isBlocked` must change, and what it must become. The whole flip is
 * expressed this way — never as an edit of its own until pass 3 — because a strike's mute
 * band and its collateral gap band land on the same tau often enough that emitting both as
 * independent `replaceTau`s would put two edits on one tau, where only the first can land.
 */
interface FlagFlip {
  tauId: string;
  /** the recorded band's slice of that tau, on the lane ref's source clock */
  span: Band;
  /** the whole live tau, so the stamp can tell "band covers the tau" from "band covers part" */
  tauSpan: Band;
  /** what `isBlocked` must become */
  blocked: boolean;
  /** the tau's own audio params, for the bare-flip edit pass 3 may have to mint */
  seg: { mediaRefId: string; offset: RefT; duration: number; speed?: number; gain?: number };
  text: string;
}

/** The comp or track tau list a lane's bands live in (`laneComp`, `laneTrack`). */
function laneTaus(project: ResolvedProject, lane: AppliedLane): { taus: Tau[] } | { reason: string } {
  if (lane.track !== undefined) {
    const track = laneTrack(project, lane);
    return track ? { taus: track.scene.timeline.superTau.taus } : { reason: `track "${lane.track}" no longer in the project` };
  }
  const rc = laneComp(project, lane);
  if (!rc) return { reason: `composition "${lane.comp ?? "?"}" no longer in the project` };
  return { taus: rc.composition.timeline.superTau.taus };
}

/**
 * Turn the flag lanes into per-tau flip requests against the LIVE document.
 *
 * Two things are checked here and one is deliberately left to `stampFlagFlips`. Checked: every
 * covering tau is still in the state the row says it left it in (else someone got there first),
 * and the covering taus still span the whole band (else part of it was cut away). Left open: a
 * covering tau that SPILLS past the band. That is not automatically staleness — the ordinary
 * strike redo produces it, because the undo merged the struck clip with the gap it restored and
 * the re-cut in this very batch splits them apart again. Whether the spill is resolvable depends
 * on the edits the other lanes build, which is exactly what the stamp can see and this cannot.
 */
function planFlagFlips(project: ResolvedProject, lanes: AppliedLane[]): FlagFlip[] | { reason: string } {
  const out: FlagFlip[] = [];
  for (const lane of lanes) {
    // A `mute` lane records material that BECAME blocked, so its inverse unblocks — and the
    // live taus must still be blocked for that to mean anything. `unmute` is the mirror.
    const wantBlocked = lane.kind === "unmute";
    const found = laneTaus(project, lane);
    if ("reason" in found) return { reason: found.reason };
    const what = wantBlocked ? "restored" : "struck";
    for (const [b0, b1] of lane.bands) {
      const on = found.taus
        .filter(isAudioTau)
        .map((tau) => ({ tau, a: tau.audioSegment }))
        .filter(({ a }) => a.mediaRefId === lane.refId && a.offset != null && a.duration != null)
        .map(({ tau, a }) => ({ tau, lo: a.offset, hi: plus(a.offset, a.duration), a }));
      // of a composition that plays the stretch twice, the clip it was made in
      const own = lane.track !== undefined ? null : lane.kind === "unmute" ? piecesFrom(on, lane.to?.id) : lane.kind === "mute" ? ownPieces(on, lane) : null;
      const hits = (own ?? on)
        .filter((c) => c.lo < b1 - EPS && c.hi > b0 + EPS)
        .sort((x, y) => x.lo - y.lo);
      if (hits.length === 0) {
        return { reason: `the ${what} span is no longer in this ${lane.track === undefined ? "composition" : "track"} — use undo` };
      }
      if (hits.some((c, i) => i > 0 && c.lo < hits[i - 1].hi - EPS)) return { reason: `the composition plays the ${what} span in more than one clip, and the one it was made in is gone — use undo` };
      for (const c of hits) {
        if ((c.tau.isBlocked === true) === wantBlocked) {
          return { reason: `this span is already ${wantBlocked ? "muted" : "audible"} here (a later edit changed it) — use undo` };
        }
      }
      let cursor = b0;
      for (const c of hits) {
        if (c.lo > cursor + EPS) return { reason: `part of the ${what} span is gone (a later edit removed it) — use undo` };
        cursor = later(cursor, c.hi);
      }
      if (cursor < b1 - EPS) return { reason: `part of the ${what} span is gone (a later edit removed it) — use undo` };
      for (const c of hits) {
        out.push({
          tauId: c.tau.id,
          // The band's slice of this tau — the flip is only ever asked for over material the
          // row actually recorded, never the whole tau just because it overlaps.
          span: [later(c.lo, b0), earlier(c.hi, b1)],
          tauSpan: [c.lo, c.hi],
          blocked: wantBlocked,
          seg: { mediaRefId: lane.refId, offset: c.lo, duration: c.a.duration, speed: c.a.speed, gain: c.a.gain },
          text: c.tau.text?.string ?? "",
        });
      }
    }
  }
  return out;
}

/**
 * Apply the flip requests to the assembled batch.
 *
 * A request whose tau another lane is already replacing is FOLDED into that edit — the flag
 * rides on whichever new specs land inside its span — so the tau still gets exactly one
 * `replaceTau`. A request nobody else touched mints its own: same ref, offset, duration,
 * speed and gain, same text, one bit different. Geometry-preserving and id-preserving
 * (replaceTau's first piece reuses the original id), which is what lets it sit in the same
 * batch as anything else.
 *
 * A spec that only PARTLY overlaps a request's span is refused rather than split: the split
 * would have to re-carve text across the new edge, and a request always addresses one whole
 * live tau, so an overlap means the two lanes disagree about the document — exactly the
 * situation where guessing corrupts.
 */
function stampFlagFlips(edits: Edit[], plan: FlagFlip[]): { edits: Edit[] } | { reason: string } {
  if (plan.length === 0) return { edits: [...edits] };
  const byTau = new Map<string, FlagFlip[]>();
  for (const f of plan) byTau.set(f.tauId, [...(byTau.get(f.tauId) ?? []), f]);
  const folded = new Set<string>();
  for (const ed of edits) {
    if (ed.type !== "replaceTau") continue;
    const flips = byTau.get(ed.tauId);
    if (!flips) continue;
    for (const spec of ed.newTaus) {
      if (!spec.mediaRefId || spec.offset == null || spec.duration == null) continue;
      const s0 = spec.offset;
      const s1 = spec.offset + spec.duration;
      const hit = flips.find((f) => s0 < f.span[1] - EPS && s1 > f.span[0] + EPS);
      if (!hit) continue;
      if (s0 < hit.span[0] - EPS || s1 > hit.span[1] + EPS) {
        // The spec reaches outside the material the row asked to flip. CLEARING a flag over a
        // superset is safe, and is the ordinary strike revert: the only lane that widens a spec
        // past its tau is `revertCutLane` merging back the gaps it is restoring, and that
        // material was audible before the mute, so it wants exactly the flag the mute is losing.
        // SETTING one over a superset would mute material nobody recorded as struck — refuse.
        if (hit.blocked) return { reason: "this span was re-split by another part of the same revert — use undo" };
      }
      if (hit.blocked) spec.isBlocked = true;
      else delete spec.isBlocked;
    }
    folded.add(ed.tauId);
  }
  const out = [...edits];
  for (const [tauId, flips] of byTau) {
    if (folded.has(tauId)) continue;
    // Nothing else in this batch is splitting the tau. A band covering part of it splits it there
    // (an undone strike is one clip again, and its redo mutes the part that was struck); the
    // store carves the text.
    const [{ seg, tauSpan: [lo, hi], blocked, text }] = flips;
    const inside = flips.flatMap((f) => f.span).filter((x) => x - lo > EPS && hi - x > EPS).sort((a, b) => a - b);
    const cuts = [lo, ...inside.filter((x, i) => i === 0 || x - inside[i - 1] > EPS), hi];
    const newTaus = cuts.slice(1).map((end, i): TauSpec => {
      const mid = between(cuts[i], end);
      const flipped = flips.some((f) => f.span[0] <= mid && mid < f.span[1]);
      return {
        mediaRefId: seg.mediaRefId,
        offset: cuts[i],
        duration: cuts.length === 2 ? seg.duration : end - cuts[i],
        ...(seg.speed != null ? { speed: seg.speed } : {}),
        ...(seg.gain != null ? { gain: seg.gain } : {}),
        ...(cuts.length === 2 ? { text } : {}),
        suppressAutoMerge: true,
        ...(flipped === blocked ? { isBlocked: true } : {}),
      };
    });
    out.push({ type: "replaceTau", tauId, newTaus });
  }
  return { edits: out };
}

// ─── cut (filler Remove / remove-pool rows / delete-range) ───────────────────

type Anchored = CompCutLane | CompUnmuteLane | CompRestoreLane;
type Clocks = Map<TrackName, TrackSeg[]>;

/** A lane with its bands, and its clip's span, where they are on the sequence now, so that a spread (or any
 *  insert) before or in them since it was recorded is absorbed. Null when that cannot be known. */
function whereLaneIs<L extends Anchored>(lane: L, clocks: Clocks): L | null {
  const { ends } = lane;
  if (!ends) return refreshFromSource(lane, clocks);
  // The clip it was made in, or that has it. What is muted is a clip itself, whatever is beside it.
  const clip = lane.kind === "cut" ? lane.host : lane.kind === "restore" ? lane.to : undefined, end = clip && plus(clip.offset, clip.duration);
  const now = ([a, b]: Band, of: (e: NonNullable<Anchored["ends"]>[number]) => TrackEnds | undefined, edges: readonly [Edge, Edge]) =>
    spanNow(clocks, [refAsSeq(a), refAsSeq(b)], ends.map((e) => ({ track: e.track, ends: of(e) })), edges);
  const at = (x: RefT, edge: RefT | undefined): boolean => edge === undefined || Math.abs(x - edge) < SAME;
  const bands: Band[] = [];
  for (const [k, b] of lane.bands.entries()) {
    const is = now(b, (e) => e.bands[k], [at(b[0], clip?.offset) ? "starts" : "ends", at(b[1], end) ? "ends" : "starts"]);
    if (!is || is[1] - is[0] < EPS) return null;
    bands.push(is);
  }
  if (lane.kind === "unmute" || !lane.host) return { ...lane, bands };
  const { offset, duration } = lane.host, span = now([offset, plus(offset, duration)], (e) => e.host, ["starts", "ends"]);
  return { ...lane, bands, host: span ? { offset: span[0], duration: Math.abs(span[1] - span[0] - duration) < SAME ? duration : span[1] - span[0] } : undefined };
}

/** The same for a row recorded before `ends`, by the one track it names. It falls back to the stored bands when
 *  that is gone or no longer plays there: the lane's own revert then guards on them. */
function refreshFromSource<L extends Anchored>(lane: L, clocks: Clocks): L {
  if (!lane.src?.bands.length || !lane.bands.length) return lane;
  const segs = clocks.get(lane.src.track);
  if (!segs) return lane;
  const bands: Band[] = [];
  for (const [sa, sb] of lane.src.bands) {
    const a = endInSequence(segs, sa, 1);
    const b = endInSequence(segs, sb, -1);
    if (a == null || b == null || b - a < EPS) return lane; // can't re-project — use stored bands
    bands.push([a, b]);
  }
  // The recorded clip's span (`host`) is on the stored clock too. It moves with the bands when
  // they all moved by the same amount; otherwise it no longer says where the clip is, and is
  // dropped (the cut's undo then judges against every clip on the recording, as before `host`).
  const d = bands.length === lane.bands.length ? bands[0][0] - lane.bands[0][0] : NaN;
  const even = !Number.isNaN(d) && bands.every((x, i) => Math.abs(x[0] - lane.bands[i][0] - d) < EPS && Math.abs(x[1] - lane.bands[i][1] - d) < EPS);
  const host = lane.kind === "unmute" ? undefined : lane.host;
  if (even && Math.abs(d) < SAME) return lane; // nothing before it moved: the recorded numbers, to the bit
  return { ...lane, bands, ...(host ? { host: even ? { offset: plus(host.offset, d), duration: host.duration } : undefined } : {}) };
}

/** What a clip that comes back whole says: what it said (`said`), but for the words that are others now. One
 *  silenced on its track since is no longer the sequence's, and the app refuses a clip that says it is. */
export function saidNow(project: ResolvedProject, refId: string, { offset, duration }: { offset: RefT; duration: number }, said: string): string {
  const words = project.sequenceWordsById.get(refId);
  if (!words) return said;
  const now = sliceFormattedWords(words, offset, duration);
  const was = [...said.matchAll(/(\S+)(\s*)/g)].map(([as, word]) => ({ as, key: wordKeys(word).join(" ") }));
  let from = 0;
  const text = now.map((w) => {
    const at = was.findIndex((x, i) => i >= from && x.key === wordKeys(w.formatted).join(" "));
    if (at < 0) return w.formatted + w.trailing;
    from = at + 1;
    return was[at].as;
  });
  return text.length === was.length && from === was.length ? said : text.join("") || (isBlank(said) ? said : " ");
}

/** Revert a comp-level cut: re-open exactly the recorded band inside a live removed
 *  band, as a trim-out/extend of the neighbouring same-ref clip (or an inserted piece
 *  when the band is an interior island of the gap). Audio/timing restore exactly; a
 *  full-gap revert re-merges the split (tau ids differ — nothing user-visible cares).
 *
 *  Containment guard, learned the hard way: back-to-back cuts merge into ONE removed
 *  band, so exact-edge matching would grey exactly the rows you most want to fine-tune.
 *  The recorded span need only be CONTAINED in a live gap; only grey when part of it is
 *  now audible (a later edit restored or consumed material inside it).
 *
 *  No explicit text needed (unlike the silence revert): a cut was comp-level, the
 *  sequence still plays the span, so its words are still in the sequence's
 *  formattedWords — the re-carve brings them back by construction (the trim-out rule). */
function revertCutLane(
  project: ResolvedProject,
  lane: CompCutLane,
  flagPlan: FlagFlip[],
): { edits: Edit[] } | { reason: string } {
  if (lane.bands.length === 0) return { reason: "the row does not say what was cut — use undo" };
  const rc = laneComp(project, lane);
  if (!rc) return { reason: `composition "${lane.comp ?? "?"}" no longer in the project` };
  const taus: Tau[] = rc.composition.timeline.superTau.taus;
  // A clip taken whole comes back as the clip it was, where it was, while the clip it stood before
  // is still there; growing the clip beside it (below) would make one clip of the two.
  const { said, clip, host: was } = lane, before = lane.ahead?.find((id) => taus.some((t) => t.id === id)) ?? lane.before;
  if (before !== undefined && said !== undefined && clip && was && !taus.some((t) => t.id === clip.id) && (before === null || taus.some((t) => t.id === before))) {
    const { offset, duration } = was;
    return { edits: [{ type: "restoreTaus", compositionId: rc.composition.id, beforeTauId: before, newTaus: [{ mediaRefId: lane.refId, offset, duration, text: saidNow(project, lane.refId, was, said), clip }], ...(lane.wentWith ? { wentWith: lane.wentWith } : {}) }] };
  }
  // Same-ref kept clips in comp order, with their source coverage.
  const allClips = taus.flatMap((tau, order) => {
    if (!isAudioTau(tau)) return [];
    const a = tau.audioSegment;
    return a.mediaRefId === lane.refId && a.offset != null && a.duration != null ? [{ tau, order, lo: a.offset, hi: plus(a.offset, a.duration), a }] : [];
  });
  if (allClips.length === 0) return { reason: "no clip on this source remains in the composition" };
  // A row that recorded the clip it cut is judged against that clip's own pieces only. A
  // composition can play the same stretch of the recording twice (two clips overlapping in
  // source time); judged against every clip on the recording, the other clip's audio inside
  // the band read as "audible again", and undoing one clip's cut refused the other's.
  const own = ownPieces(allClips, lane);
  const clips = own ?? allClips;

  // A piece wholly outside the host's span (an island restored inside the gap) needs
  // EXPLICIT text: there is no host text to carve. Render it from the lane ref's
  // formattedWords (the sequence still plays the span — a cut was comp-level), the same
  // source warnOfOtherWords checks against. A piece holding the host is carved (below).
  const refWords = project.sequenceWordsById.get(lane.refId) ?? [];
  const textFor = (off: RefT, dur: number): string | undefined =>
    refWords.length > 0 ? renderFormattedWords(sliceFormattedWords(refWords, off, dur)) : undefined;
  const spec = (a: (typeof clips)[number]["a"], off: RefT, dur: number, isBlocked: boolean, withText: boolean): TauSpec => ({
    ...pieceOf(a, off, dur, { isBlocked }),
    ...(withText ? { text: textFor(off, dur) } : {}), // omitted → carve keeps the old text
  });

  const edits: Edit[] = [];
  const targeted = new Map<string, { host: (typeof clips)[number]; bands: Band[] }>();
  for (let [b0, b1] of lane.bands) {
    // Absorb SUB-FRAME overhang before judging audibility. `refreshCutFromSource`
    // re-projects the band through the SPEAKING track's scene clock; the comp is laid out
    // on the combined-sequence clock, and the two only coincide while both tracks keep the
    // same length. A spread nudge on the CO-SPEAKER's track breaks that: on 2026-07-29 a
    // `spread-tight-seam` batch left every re-projection a constant 7.8ms early, so each
    // band overhung its neighbouring clip by 7.8ms and the guard below greyed 110 rows
    // that were plainly revertible (the band width and the live gap width still matched
    // exactly). No edit builder emits a clip shorter than MIN_TRIM_DUR, so an overhang
    // under one frame CANNOT be restored material — it is projection drift. Clamp it to
    // the clip edge; anything bigger still falls through to the guard.
    for (const c of clips) {
      if (c.hi > b0 + EPS && c.hi - b0 < MIN_TRIM_DUR && c.hi < b1) b0 = c.hi;
      if (c.lo < b1 - EPS && b1 - c.lo < MIN_TRIM_DUR && c.lo > b0) b1 = c.lo;
    }
    // Guard: audible material inside the recorded span → a later edit restored part
    // of it (or the span was never fully cut here) — grey, use undo.
    if (clips.some((c) => c.lo < b1 - EPS && c.hi > b0 + EPS)) {
      return { reason: "part of the span is audible again (a later edit restored it) — use undo" };
    }
    // The live removed band containing the span: between the nearest same-ref clip
    // ending at/before b0 (L) and the nearest starting at/after b1 (R). They must be
    // ADJACENT in comp order (nothing between them) for the gap to be one clean band.
    const L = clips.filter((c) => c.hi <= b0 + EPS).sort((x, y) => y.hi - x.hi)[0] ?? null;
    const R = clips.filter((c) => c.lo >= b1 - EPS).sort((x, y) => x.lo - y.lo)[0] ?? null;
    if (!L && !R) return { reason: "the removed band no longer borders any clip — use undo" };
    // Judged by the row's own pieces, a band with no piece of that clip on one side must be at
    // that end of the clip: anything else means the pieces are no longer all in a row.
    if (own && lane.host && ((!L && b0 > lane.host.offset + MIN_TRIM_DUR) || (!R && b1 < lane.host.offset + lane.host.duration - MIN_TRIM_DUR))) {
      return { reason: "the clip this row cut is no longer in pieces around this span — use undo" };
    }
    if (L && R && clips.some((c) => c.order > L.order && c.order < R.order)) {
      return { reason: "the composition was rearranged around this span — use undo" };
    }
    if (L && R && R.order < L.order) {
      return { reason: "the composition was reordered here (clips no longer forward-ordered) — use undo" };
    }
    // Snap to the gap edges when the sliver left over would be sub-MIN (re-merge case).
    if (L && b0 - L.hi < MIN_TRIM_DUR) b0 = L.hi;
    if (R && R.lo - b1 < MIN_TRIM_DUR) b1 = R.lo;
    if (b1 - b0 < MIN_TRIM_DUR) return { reason: "recorded span too small to restore" };

    // Assign the band to the clip whose replaceTau will carry it: the one it abuts, else
    // the left neighbour (interior island), else the right (a cut at comp start).
    const host = L && b0 <= L.hi + EPS ? L : R && b1 >= R.lo - EPS ? R : (L ?? R);
    const g = targeted.get(host.tau.id) ?? { host, bands: [] as Band[] };
    g.bands.push([b0, b1]);
    targeted.set(host.tau.id, g);
  }

  // One replaceTau per host clip, covering EVERY band assigned to it. Built as the union
  // of the host's own span with its restored bands: abutting bands merge into an extension,
  // disjoint ones stay separate interior pieces, and several bands landing in the same
  // merged gap — the `silence` batch's normal shape once neighbouring removals coalesce —
  // are simply more intervals in that union. Emitting them as independent replaceTaus is
  // what could not work: the second edit would address a tau the first had already split,
  // which is why this used to refuse with "multiple removed bands share one clip edge" and
  // greyed 18 of 281 `silence` rows that were perfectly restorable.
  for (const { host, bands } of targeted.values()) {
    // The material coming back has the mute flag it had when it was cut: the recorded clip's
    // (rows without one restore it audible). A host whose flag differs does not absorb its
    // restored bands: the gap after a struck run is hosted by the struck clip itself, and
    // merging the two would mute the material coming back — one flag for two spans that need
    // different ones. Kept apart, the host keeps its own flag and each band gets its own.
    //
    // When the row also carries the `mute` lane for that host (the ordinary strike revert, both
    // kinds on one row), the flag is about to be CLEARED, so the two spans want the same flag
    // after all and the merge is both safe and necessary: it restores the clip as one piece, the
    // shape the redo's re-cut needs — excising a band that is a whole standalone clip is a range
    // delete, which `buildCompCutBatchEdits` refuses by design.
    const clearing = flagPlan.some((f) => f.tauId === host.tau.id && !f.blocked);
    const blockedHost = host.tau.isBlocked === true && !clearing;
    const blockedBands = lane.clip?.isBlocked === true;
    const apart = blockedHost !== blockedBands;
    const merged: Band[] = [];
    const pieces: Band[] = apart ? [] : [[host.lo, host.hi]];
    for (const [x0, x1] of [...bands, ...pieces].sort((p, q) => p[0] - q[0])) {
      const last = merged[merged.length - 1];
      if (last && x0 <= last[1] + EPS) last[1] = later(last[1], x1);
      else merged.push([x0, x1]);
    }
    if (apart) {
      merged.push([host.lo, host.hi]);
      merged.sort((p, q) => p[0] - q[0]);
    }
    // A piece that holds the host (as it was, or grown) is carved from the host's own text:
    // carveText keeps the host's words as the clip had them, trailing included, and takes only
    // the words it gained from the sequence. Rendering the whole piece from the sequence gave the
    // host's last word the SEQUENCE's separator ("I know. " where the clip said "I know.\n"),
    // and the join after the undo kept it. A piece wholly new (an island) is rendered.
    //
    // Material coming back has the volume curve the clip had there, not what the cut left of it on
    // the piece beside it, unless that piece's was changed since.
    const was = lane.clip?.audioSegment;
    const curve = was?.effects?.length && hasEffectsOf(was, host.a) ? was : undefined;
    const newTaus = merged.map(([p0, p1]) => {
      const isHostSpan = Math.abs(p0 - host.lo) < EPS && Math.abs(p1 - host.hi) < EPS;
      const holdsHost = p0 < host.hi - EPS && p1 > host.lo + EPS;
      // Kept apart, a piece is the host or a band, each with its own flag; merged, the two
      // flags are the same one.
      return {
        ...spec(host.a, p0, p1 - p0, isHostSpan ? blockedHost : blockedBands, !holdsHost),
        ...(curve && !isHostSpan ? { effects: withIdsOf(effectsOfPiece(curve, p0, p1 - p0), host.a.effects) } : {}),
      };
    });
    // An edge the cut took off comes back with the fade it had.
    const fades = was ? fadesGivenBack(was, host.tau, newTaus) : [];
    edits.push({ type: "replaceTau", tauId: host.tau.id, newTaus: newTaus.map((n, i) => ({ ...n, ...fades[i] })), ...(lane.trim !== undefined ? { trim: lane.trim } : {}) });
  }
  return { edits };
}

/**
 * The pieces a cut left of the clip its row recorded (`lane.clip`, `lane.host`), in
 * composition order: the first piece keeps the clip's id (replaceTau gives its first piece the
 * old id), and the rest follow it among the clips on the same recording, each inside the clip's
 * span and after the last. Null when the row recorded no clip or its first piece is gone: the
 * caller then judges against every clip on the recording, as rows without the record always were.
 */
function ownPieces<C extends { tau: Tau; lo: RefT; hi: RefT }>(clips: C[], lane: CompCutLane): C[] | null {
  return lane.host ? piecesFrom(clips, lane.clip?.id, [lane.host.offset, plus(lane.host.offset, lane.host.duration)]) : null;
}
/** The clip with this id and those after it that go on in the recording from where the last one ended, inside `within`. */
function piecesFrom<C extends { tau: Tau; lo: RefT; hi: RefT }>(clips: C[], id: string | undefined, within?: Band): C[] | null {
  const k = clips.findIndex((c) => c.tau.id === id);
  if (k < 0) return null;
  const out: C[] = [];
  for (const c of clips.slice(k)) {
    const last = out.at(-1);
    if ((within && (c.lo < within[0] - EPS || c.hi > within[1] + EPS)) || (last && c.lo < last.hi - EPS)) break;
    out.push(c);
  }
  return out.length > 0 ? out : null;
}

// ─── silence (redact-family) ─────────────────────────────────────────────────

export interface SpacerSpan<C extends RefT = RefT> {
  tau: Tau<C>;
  /** the spacer's slice of the lane's SOURCE clock (what its gain:0 gap displaced) */
  src: Band | null; // null = unmappable (neighbour gap disagrees with spacer length)
  /** the speed of the clip beside it, which what it displaced played at */
  speed: number | undefined;
}
type MappedSpacer = SpacerSpan<TrackT> & { src: Band };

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

/** The silence that is this band and no more, wherever `mapSpacers` would have it: as long as the band, and
 *  the clip it was laid over whole, or flush with the audio that ends or starts there. Silences side by
 *  side need not lie as the recording does (the app cuts some of it away), and mapping them in order
 *  then puts a clip back at another one's place. */
function thatBandAlone(taus: TrackTau[], lane: TrackSilenceLane, spacers: SpacerSpan<TrackT>[], band: Band<TrackT>): MappedSpacer | undefined {
  const was = lane.clip?.audioSegment, whole = !!was && Math.abs(was.offset - band[0]) < EPS && Math.abs(was.duration - (band[1] - band[0])) < EPS;
  for (const s of spacers) {
    const at = taus.indexOf(s.tau), [l, r] = [taus[at - 1]?.audioSegment, taus[at + 1]?.audioSegment];
    const clip = whole && s.tau.id === lane.clip?.id ? was
      : l?.mediaRefId === lane.refId && Math.abs(l.offset + l.duration - band[0]) < EPS ? l
      : r?.mediaRefId === lane.refId && Math.abs(r.offset - band[1]) < EPS ? r : undefined;
    if (clip && Math.abs(recordedUnder(renderedDuration(s.tau.audioSegment), clip) - (band[1] - band[0])) < EPS) return { ...s, src: band, speed: clip.speed };
  }
  return undefined;
}

const addBands = <T extends RefT>(to: Band<T>[], more: Band<T>[]): void => {
  to.push(...more);
  to.sort((a, b) => a[0] - b[0]);
};
/** `owners`: whose each band of a composition's is (`GivenTo.to`), where a row says. */
type RestoreLane = Extract<AppliedLane, { kind: "restore" }> & { owners?: Map<Band, string> };

/**
 * Invert a `restore` lane — material that BECAME audible (a trim-out extend, the restore
 * gesture, or the revert of a redact/cut). The inverse is to take it away again, and which
 * "away" depends on the layer the lane was recorded on:
 *
 *   comp lane  → cut the span back out of the composition clip (output shortens, no spacer)
 *   track lane → silence it back in place (gain:0 spacer holds the length)
 *
 * Both go through the ordinary builders (`buildCompCutBatchEdits` / `buildTrackRedactBatchEdits`) rather
 * than minting taus here — same rule as the rest of this module, and it means the inverse
 * is exactly the audited forward op.
 *
 * The bands live in the ref's source (audioSegment.offset) coordinate, which is what both
 * builders' source-coordinate paths expect (edits.ts:290) — no conversion.
 *
 * MULTI-BAND: a track lane routinely carries several bands — reverting a redact replaces one
 * spacer with [audio][spacer][audio]…, and the capture groups all that audio into a single
 * lane — so the track path goes through `buildTrackRedactBatchEdits`, which groups spans by
 * their covering tau and emits one replaceTau per tau. Calling the single-span builder in a
 * loop would be wrong: the second call would address a tau the first call's edit had split.
 * The comp path is multi-band for the same reason, via `buildCompCutBatchEdits` — undoing a
 * multi-band comp cut restores every band in ONE lane, so its redo has to re-cut them all.
 */
/**
 * The lanes with every `restore` lane on one ref (and one composition or track) folded into the
 * first, its bands all together. An undo of a silence with many bands records one restore lane
 * per band, all in the clip the undo joined back. Each lane's re-silence is built against the
 * same live document, so a second lane's edit addressed the clip by the id the first had already
 * split, and the redo laid its pieces out wrong (spans thousands of seconds long). One batch
 * per ref splits the clip once, at every band.
 */
function withRestoresMerged(lanes: AppliedLane[]): AppliedLane[] {
  const first = new Map<string, RestoreLane>();
  const out: AppliedLane[] = [];
  for (const l of lanes) {
    if (l.kind !== "restore") { out.push(l); continue; }
    const of = l.track === undefined ? l.to?.id : undefined, owners = of === undefined ? [] : l.bands.map((b): [Band, string] => [b, of]);
    const k = `${l.refId}|${l.comp ?? ""}|${l.track ?? ""}|${l.trim ?? ""}`;
    const f = first.get(k);
    if (!f) {
      const copy: RestoreLane = l.track === undefined ? { ...l, bands: [...l.bands], owners: new Map(owners) } : { ...l, bands: [...l.bands] };
      first.set(k, copy);
      out.push(copy);
    } else if (f.track === undefined) {
      addBands(f.bands, l.bands);
      for (const [b, id] of owners) f.owners?.set(b, id);
    }
    else if (l.track !== undefined) addBands(f.bands, l.bands);
  }
  return out;
}

function revertRestoreLane(
  project: ResolvedProject,
  lane: RestoreLane,
): { edits: Edit[]; trackMediaRefId?: string } | { reason: string } {
  const producible = <T extends RefT>(all: Band<T>[]) => all.filter(([b0, b1]) => b1 - b0 >= MIN_TRIM_DUR);
  const tooSmall = { reason: "recorded span too small to re-remove" };

  if (lane.track === undefined) {
    const bands = producible(lane.bands);
    if (bands.length === 0) return tooSmall;
    const name = lane.comp ?? laneComp(project, lane)?.composition.name;
    if (!name) return { reason: "its composition is no longer in the project" };
    // A band that is a clip of its own (one an undo put back whole) goes whole.
    const taus = laneComp(project, lane)?.composition.timeline.superTau.taus ?? [];
    const isBand = ({ audioSegment: a }: Tau, [b0, b1]: Band) => a?.mediaRefId === lane.refId && Math.abs(a.offset - b0) < 1e-6 && Math.abs(a.offset + a.duration - b1) < 1e-6;
    const whole: Tau[] = [], parts: { s0: RefT; s1: RefT; tauId: string }[] = [];
    for (const b of lane.bands) {
      const has = taus.filter(({ audioSegment: a }) => a?.mediaRefId === lane.refId && holdsSpan(a, b[0], b[1], 1e-6));
      const t = has.find((x) => x.id === lane.owners?.get(b)) ?? (has.length === 1 ? has[0] : undefined);
      if (has.length > 1 && !t) return { reason: "the composition plays this in more than one clip now, and the one it was given to is gone — use undo" };
      if (t && isBand(t, b)) whole.push(t);
      else if (!bands.includes(b)) continue;
      else if (t) parts.push({ s0: b[0], s1: b[1], tauId: t.id });
      else return { reason: `can't re-cut this span (no kept clip contains [${b[0].toFixed(3)}, ${b[1].toFixed(3)}]) — use undo` };
    }
    // Comp-level: excise every other band again. Grouped by covering clip inside the builder, which
    // resolves clips fresh against the live comp, so a split since the restore is absorbed.
    // This used to refuse anything but a single band, on the reasoning that a comp restore is
    // an edge move and so could only be one span. That is true of the restore GESTURE and
    // false of the case that matters: undoing a multi-band comp cut restores every band it
    // removed, in one lane. Refusing it made redo of a two-strike `apply-strikes` impossible.
    let batch;
    try {
      batch = buildCompCutBatchEdits(project, name, parts, lane.refId);
    } catch (err) {
      return { reason: `can't re-cut this span (${(err as Error).message}) — use undo` };
    }
    // ALL-OR-NOTHING, like the track path below. A partial re-cut is the failure this whole
    // change is about: it leaves audio the original edit had removed, silently.
    if (batch.skipped.length > 0) {
      return { reason: `can't re-cut this span (${batch.skipped[0].reason}) — use undo` };
    }
    // A trim's fades stay on the edge it moves back. Rows that do not say (AppliedLane.trim) are
    // of a time when a cut kept them too.
    return { edits: [...batch.edits.map((e) => (e.type === "replaceTau" ? { ...e, trim: lane.trim ?? true } : e)), ...whole.map((t) => ({ type: "replaceTau" as const, tauId: t.id, newTaus: [] }))] };
  }

  // Track-level: re-silence.
  const bands = producible(lane.bands);
  if (bands.length === 0) return tooSmall;
  const track = laneTrack(project, lane);
  if (!track) return { reason: `track "${lane.track}" no longer in the project` };

  // Guard: EVERY band must still be audible. Already silenced (or gone) means a later edit
  // got there first — re-silencing would be a no-op at best and wrong at worst. All-or-
  // nothing, matching the module's multi-lane atomicity rule.
  for (const [b0, b1] of bands) {
    const audible = track.scene.timeline.superTau.taus.some(
      (t) => t.audioSegment?.mediaRefId === lane.refId && holdsSpan(t.audioSegment, b0, b1, EPS),
    );
    if (!audible) return { reason: "this span is no longer audible here (a later edit changed it) — use undo" };
  }
  const batch = buildTrackRedactBatchEdits(
    project,
    bands.map(([s0, s1]) => ({ track: trackById(track.mediaRef.id), s0, s1 })),
  );
  if (batch.skipped.length > 0) {
    return { reason: `can't re-silence this span (${batch.skipped[0].reason}) — use undo` };
  }
  // without the batch's own rebuild: the plan ends with one for all its lanes
  return { edits: batch.edits.filter((e) => e.type !== "rebuildSequenceAlignment"), trackMediaRefId: track.mediaRef.id };
}

/** The silences one row made on one track, all together: two of them (the end of one clip, the start
 *  of the next) can lie in one live silence, which one edit must split at both. */
function revertSilences(
  project: ResolvedProject,
  lanes: TrackSilenceLane[],
): { edits: Edit[]; trackMediaRefId: string } | { reason: string } {
  const [lane] = lanes;
  const all = lanes.flatMap((l) => l.bands.map((band) => ({ band, of: l })));
  const track = laneTrack(project, lane);
  if (!track) return { reason: `track "${lane.track}" no longer in the project` };
  const taus = track.scene.timeline.superTau.taus;

  // Guard 1: any part of a recorded band audible again (an audio clip covers it) → grey.
  // Containment is fine (adjacent redacts merged into one silenced gap must not grey
  // each other); AUDIBLE material inside the band is the only disqualifier.
  for (const { band: [b0, b1] } of all) {
    const audible = taus.some((t) => {
      const a = t.audioSegment;
      return (
        a?.mediaRefId === lane.refId &&
        a.offset != null &&
        a.duration != null &&
        a.offset < b1 - EPS &&
        a.offset + a.duration > b0 + EPS
      );
    });
    if (audible) return { reason: "part of the span is audible again (a later edit restored it) — use undo" };
  }

  // Map live spacers to source ranges; group this lane's bands by covering spacer.
  const spacers = mapSpacers(taus, lane.refId);
  const bySpacer = new Map<string, { sp: MappedSpacer; bands: typeof all }>();
  for (const one of all) {
    const { band } = one;
    const sp = thatBandAlone(taus, one.of, spacers, band) ?? spacers.find((s): s is MappedSpacer => !!s.src && s.src[0] - EPS <= band[0] && band[1] <= s.src[1] + EPS);
    if (!sp) {
      return { reason: "the silenced gap holding this span has changed since — use undo" };
    }
    const e = bySpacer.get(sp.tau.id) ?? { sp, bands: [] };
    e.bands.push(one);
    bySpacer.set(sp.tau.id, e);
  }

  // The restored piece's TEXT must be explicit, derived from the RAW alignment (which
  // is immutable and still holds the redacted word). Omitting text would carve from the
  // PRE-edit doc's formattedWords — where the word doesn't exist (the redact dropped
  // it), so the piece would pair empty and the word would never return to the
  // transcript (and the mute-aware lints would never re-open the finding).
  const alignment: AlignmentWord[] = project.mediaRefById.get(lane.refId)?.voiceover?.metadata?.alignment ?? [];
  // …but the raw alignment has the bare words only. A row that recorded the text it removed
  // (lane.text, one string per band) gets exactly that back, provided it still says the same
  // words the alignment has there: punctuation, capitals and paragraphing survive the round
  // trip. Older rows have nothing recorded and restore the bare words, ending the paragraph.
  // Same words, whatever the punctuation: the one comparison rule (lib/word-key.ts), under
  // which the transcript's "'Cause" is the alignment's "Cause".
  const norm = (t: string) => wordKeys(t).join(" ");
  const recorded = (lane: TrackSilenceLane, b0: number, b1: number, bare: string): string | undefined => {
    // a row narrowed to its finding's bands kept every band's text until 2026-12-22: which is this
    // one's then only its words can say
    if (lane.text && lane.text.length !== lane.bands.length) return lane.text.find((t) => norm(t) === bare);
    const k = lane.bands.findIndex(([x0, x1]) => x0 >= b0 - MIN_TRIM_DUR && x1 <= b1 + MIN_TRIM_DUR);
    return k >= 0 ? lane.text?.[k] : undefined;
  };
  // With no usable record, the bare words end the way the recorded text ended (what followed
  // its last word on the track), else, as a split carves (carveMediaText), with "\n" only when
  // the piece ends where its clip did: a restored piece with more of the recording flush after
  // it sits mid-clip, and the undo's re-join keeps whatever this piece ends with. Rows recorded
  // by the old start-time rule miss a word straddling a snapped edge and land here.
  const textFor = (of: TrackSilenceLane, b0: number, b1: number, endsClip: boolean): string | undefined => {
    const words = wordsInSpan(alignment, b0, b1);
    if (words.length === 0) return undefined;
    const bare = norm(words.map((w) => w.word).join(" "));
    const was = recorded(of, b0, b1, bare);
    if (was && norm(was) === bare) return was;
    const tail = was?.match(/\s+$/)?.[0] ?? (endsClip ? "\n" : " ");
    return words.map((w) => w.word).join(" ") + tail;
  };

  // Audio piece params from a same-ref neighbour (the redact split preserved them).
  const neighbourAudio = (spTau: TrackTau): Pick<TauSpec, "gain" | "speed" | "channels" | "ignoreAlignment"> => {
    const idx = taus.indexOf(spTau);
    for (const j of [idx - 1, idx + 1, idx - 2, idx + 2]) {
      const a = taus[j]?.audioSegment;
      if (a?.mediaRefId === lane.refId) {
        return { gain: a.gain ?? 1, speed: a.speed ?? 1, ...(a.channels ? { channels: a.channels } : {}), ...(taus[j].ignoreAlignment ? { ignoreAlignment: true } : {}) };
      }
    }
    return { gain: 1, speed: 1 };
  };

  const edits: Edit[] = [];
  for (const { sp, bands } of bySpacer.values()) {
    const [sL, sR] = sp.src;
    const like = { ...neighbourAudio(sp.tau), speed: sp.speed ?? 1 };
    // Does the recording carry on after this silenced gap (the next clip of the same recording
    // starts where the gap's silence ends)? Then a piece ending at sR is mid-clip.
    let gapEnd = sR as number;
    let flushAfter = false;
    for (const t of taus.slice(taus.indexOf(sp.tau) + 1)) {
      const a = t.audioSegment;
      if (a && !a.mediaRefId) { gapEnd += recordedUnder(renderedDuration(a), sp); continue; }
      flushAfter = a?.mediaRefId === lane.refId && a.offset != null && Math.abs(a.offset - gapEnd) <= EPS;
      break;
    }
    const audio = (of: TrackSilenceLane, off: RefT, dur: number): TauSpec => ({
      mediaRefId: lane.refId,
      offset: off,
      duration: dur,
      ...like,
      suppressAutoMerge: true,
      ...(of.clip?.audioSegment ? keptByPieces(of.clip, [{ mediaRefId: lane.refId, offset: off, duration: dur }])[0] : {}), // its volume there, and its fade at an edge
      text: textFor(of, off, off + dur, off + dur >= sR - EPS && !flushAfter),
    });
    // Walk the spacer's source range emitting kept-silent/restored pieces. A sliver of
    // spacer under MIN_TRIM_DUR snaps into the restored band (its length folds in), so
    // the group's total length is EXACTLY preserved either way.
    const sorted = [...bands].sort((x, y) => x.band[0] - y.band[0]);
    const newTaus: TauSpec[] = [];
    let cursor = sL;
    for (let k = 0; k < sorted.length; k++) {
      const { of } = sorted[k];
      let [b0, b1]: Band = sorted[k].band;
      b0 = later(sL, b0);
      b1 = earlier(sR, b1);
      // snap to the gap edge / previous piece, which where it is the band's own is so to the bit
      if (b0 - cursor < MIN_TRIM_DUR) b0 = Math.abs(sorted[k].band[0] - cursor) < 1e-9 ? sorted[k].band[0] : cursor;
      const restAfter = k === sorted.length - 1 ? sR - b1 : Infinity;
      if (restAfter < MIN_TRIM_DUR) b1 = sR;
      if (b1 - b0 < MIN_TRIM_DUR) return { reason: "recorded span too small to restore" };
      if (b0 - cursor >= MIN_TRIM_DUR) newTaus.push(spacerSpec(playedLen(b0 - cursor, sp.speed)));
      newTaus.push(audio(of, b0, b1 - b0));
      cursor = b1;
    }
    if (sR - cursor >= MIN_TRIM_DUR) newTaus.push(spacerSpec(playedLen(sR - cursor, sp.speed)));
    edits.push({ type: "replaceTau", tauId: sp.tau.id, newTaus });
  }
  return { edits, trackMediaRefId: track.mediaRef.id };
}
