/**
 * fst/action-log.ts — the applied-edit capture for the action log (edit-history slice 0).
 *
 * The resolved log records WHAT FINDING an edit cleared; revert (slice 3) needs WHAT THE
 * EDIT ACTUALLY DID — the applied per-lane bands (a cut's applied band differs from the
 * finding span when the two-signal seam upgrade shifted it) and, for edge-moves, the
 * before-edge. Neither is reconstructible from the doc later, so both are captured at
 * write time from the pre-edit doc.
 *
 * Capture derives from the exact `Edit[]` batch that applyEdits ran — the coverage
 * difference between each replaced tau's old audio interval and its newTaus — so it can
 * never drift from the builders: whatever any builder (single cut, remove-pool batch,
 * range delete, redact, restore, trim) produced, the recorded bands are what applied.
 */

import { asRef, asSeq, later, plus, refAsTrack, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import { spanClockOfRule } from "../lint/finding-span.js";
import type { ResolvedProject, Tau, TrackTau } from "../types.js";
import type { Edit, TauSpec, StoredAround, StoredTrailing } from "../store/types.js";
import { invertTrailings } from "../store/types.js";
import { storedTrailingFor } from "../store/partial-rebuild.js";
import { storedAroundFor } from "../store/stored-around.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import { trackClipWordsOrSlice } from "../resolve-formatted-words.js";
import { trackSpeakerName, MIN_TRIM_DUR } from "./edits.js";
import { invertSetSequenceBreaks } from "../sequence-breaks.js";
import { invertSetSequenceWords } from "../sequence-words.js";
import { sceneClocks, seqToTrack, trackNamesByRef } from "../audio/track-clock.js";
import { renderedDuration, type TrackSeg } from "../coordinate-clock.js";
import { isSpacer } from "../spacer.js";
import type { RuleName } from "../lint/rule-names.js";
import { asTrackName, type TrackName } from "../id-types.js";

/** [start, end] on a lane's source (ref) clock. */
export type Band = [RefT, RefT];
/** [start, end] in TRACK time — a position in one speaker's recording, which no edit moves. */
export type TrackBand = [TrackT, TrackT];

/** What one applied `replaceTau` did to one lane, on that lane's source clock. */
export interface AppliedLane {
  /** audioSegment.mediaRefId of the edited clip — the clock the bands live on. */
  refId: string;
  /** Composition name, when the edited tau is a composition clip. */
  comp?: string;
  /** Track (speaker) name, when the edited tau is a track-scene clip. */
  track?: TrackName;
  /**
   * cut     — material removed from the lane (output shortens)
   * silence — material silenced in place (gain:0 spacer holds the length)
   * restore — material that became audible (trim-out extend / restore gesture)
   * mute    — material still present but flagged `isBlocked` (apply-strikes); length-preserving
   * unmute  — material whose `isBlocked` was cleared (a mute's revert; a strike redo's target)
   *
   * `mute`/`unmute` are a FLAG change, not a geometry change: nothing moves, nothing is
   * added or removed, the tau simply stops (or starts) playing. They are the pair
   * `cut`/`restore` is for removal and `silence`/`restore` is for the spacer swap, and
   * they exist because without them a strike row recorded only the inter-word gaps its
   * re-split incidentally dropped — reverting one restored the gaps and left the speech
   * muted. A strike row normally carries BOTH
   * kinds: the `cut` gaps are real removals a revert must still put back.
   */
  kind: "cut" | "silence" | "restore" | "mute" | "unmute";
  bands: Band[];
  /** A track `silence` lane only: the transcript text each band held, one string per band,
   *  exactly as the track had it (punctuation, capitals, the break after it). Silencing
   *  drops that text from the track, and the only other copy of the words is the recording's
   *  raw alignment, which has none of the formatting: the undo puts THIS back. Absent on
   *  rows recorded before 2026-12-18, which restore the bare words. */
  text?: string[];
  /** A track `silence` lane, or a composition `cut` or `mute` lane: the clip the silence
   *  (cut, strike) was made in, as it was, to the last bit. Silencing splits it in three; undoing joins the
   *  three again, and `end - offset` is not always the duration it had (37.6 comes back
   *  37.599999999999994). The app's roll-up truncates each clip's duration to whole tenths of
   *  a second to lay out its energy, so one clip a hair short moves every later energy sample
   *  on the track by 0.1 s there, and the self-check (lib/fst/run-check.ts) compares durations
   *  bit for bit. The undo gives the joined clip THIS duration back. */
  host?: { offset: RefT; duration: number };
  /** A track `silence` lane only: what the sequence's STORED combined text had after each word
   *  the silence removed and after the stored word just before them (lib/store/types.ts,
   *  StoredTrailing). The undo's rebuild gives those words this trailing back, not the track's:
   *  the stored text can lack a paragraph break the track text has, and a restored word would
   *  otherwise come back with the break. Absent on rows recorded before 2026-12-19, whose undo
   *  takes the track's trailing for them (the self-check reports the difference). */
  storedTrailing?: StoredTrailing[];
  /** A track `silence` lane only: what the sequence held around the removed words that no merge
   *  writes back by itself (StoredAround: the alignmentSource runs over the split clip and the
   *  words, and the text of the composition clips near them). The undo's rebuild puts it back
   *  where the words are again the ones it was recorded over. Absent on rows recorded before
   *  2026-12-19. */
  storedAround?: StoredAround;
  /** A composition `cut` or `mute` lane, or a track `silence` lane (with `host`, the clip's span to the last bit):
   *  the clip the cut (or strike) was made in, as it was: its id and every field but its text (the pieces the undo
   *  joins carry the text back) — gain, speed, the mute flag, effects, the speaker. A cut
   *  leaves the clip in pieces that carry only source, span, gain and speed; the undo puts the
   *  material back between them, and joining them again gives THIS clip back
   *  (lib/fst/rejoin.ts, `rejoinCompEdits`). Absent on rows recorded before 2026-12-19, whose
   *  undo leaves the pieces flush. */
  clip?: RecordedClip;
  /** Edge-moves only: where the moved edge sat BEFORE the edit (trim revert's guard:
   *  "is the edge still where my trim left it?"). Absent when both edges moved or the
   *  clip split. */
  beforeEdge?: number;
  /** A composition clip with fades: did the edit move the clip's edges (true, a trim, which keeps
   *  their fades) or cut (false)? Undo and redo write the same kind of edit. Absent where there was
   *  no fade, and on rows recorded before 2026-12-22, when every cut at an edge kept the fade. */
  trim?: boolean;
  /**
   * Track-SOURCE anchor for a comp-level CUT (fillers, continuers, comp silence-trim,
   * delete-range) or MUTE/UNMUTE (apply-strikes). `bands` above live on the
   * COMBINED-SEQUENCE clock, which shifts under
   * any length-changing edit before them (a spread). `src` is the same removed span mapped
   * down to the immutable raw-source clock of the speaking track — the position in the
   * original recording, which never moves. Revert re-projects it onto the CURRENT sequence,
   * so a cut stays revertible however far the sequence has drifted since. Attached by
   * `attachSourceAnchors`; absent when the span couldn't be mapped (falls back to the
   * sequence-coordinate locator). Silence/track lanes are already source-clocked — no `src`.
   */
  src?: { track: TrackName; bands: TrackBand[] };
}

/** A composition clip as it stood before a cut, without its text: `AppliedLane.clip`. */
export type RecordedClip = NonNullable<TauSpec["clip"]>;

/** The clip without its text (its text's attributes kept when it has any, and the blank a clip with no
 *  words holds when that is not the "\n" a piece of ours gets: the app writes " "). */
export function recordClip(t: Tau): RecordedClip {
  const { text, ...rest } = structuredClone(t);
  return {
    ...rest,
    ...(text?.attributes?.length ? { attributes: text.attributes } : {}),
    ...(text && text.string !== "\n" && text.string.trim() === "" ? { blank: text.string } : {}),
  };
}

const EPS = 1e-6;
/** Bands thinner than this are float noise, not edits. */
const MIN_BAND = 0.001;

/** a − bs (interval subtraction), bs sorted or not. */
function subtractBands(a: Band, bs: Band[]): Band[] {
  let keep: Band[] = [a];
  for (const b of bs) {
    const next: Band[] = [];
    for (const k of keep) {
      if (b[1] <= k[0] + EPS || b[0] >= k[1] - EPS) {
        next.push(k);
        continue;
      }
      if (b[0] > k[0] + EPS) next.push([k[0], b[0]]);
      if (b[1] < k[1] - EPS) next.push([b[1], k[1]]);
    }
    keep = next;
  }
  return keep.filter((k) => k[1] - k[0] >= MIN_BAND);
}

type TauLoc = { tau: Tau; comp?: string; track?: undefined } | { tau: TrackTau; comp?: undefined; track: TrackName };

/** Find a tau by id among composition clips and track-scene clips (the only places the
 *  FST edit builders target). Null for taus elsewhere (nothing to record). */
function locateTau(project: ResolvedProject, tauId: string): TauLoc | null {
  for (const rc of project.compositions) {
    const t = rc.composition.timeline?.superTau?.taus?.find((x) => x.id === tauId);
    if (t) return { tau: t, comp: rc.composition.name ?? undefined };
  }
  for (const tr of project.tracks) {
    const t = tr.scene?.timeline?.superTau?.taus?.find((x) => x.id === tauId);
    // A track with no voice falls back to its media ref id here, so a lane's `track` is not
    // always a name: sceneClocks keys that track `track<idx>` (trackMeta), not by this id.
    if (t) return { tau: t, track: trackSpeakerName(project, tr) ?? asTrackName(tr.mediaRef.id) };
  }
  return null;
}

/**
 * Derive what an applied Edit[] batch did, per lane, from the PRE-EDIT project.
 * Pure; call with the project state the edits were built against.
 */
/**
 * Drop GEOMETRY bands thinner than one frame. A cut or restore that small is not a producible
 * edit — no builder emits a clip shorter than MIN_TRIM_DUR — so it is a boundary artifact of
 * the re-split, and recording it makes the row unrevertible for nothing. Measured 2026-07-29:
 * `apply-strikes` on a clone of a real project wrote a 0.32s `cut` lane alongside a spurious 9ms `restore`
 * lane, and the 9ms one greyed the row with "recorded span too small to re-remove". Same floor,
 * same reasoning as the drift clamp in revert.ts.
 *
 * That 0.32s cut lane was described here as "the blocked material, correct". It was NOT — a
 * strike BLOCKS, it removes no duration, so every band this filter has ever seen from a strike
 * is a collateral inter-word gap the re-split dropped, never the struck speech (forensics
 * 2026-07-30: strike A's recorded band starts at exactly the struck run's end).
 *
 * Deliberately NOT applied to `mute`/`unmute`. Those bands are read straight off the new tau
 * specs rather than derived by subtraction, so there is no band-edge slack to filter (the
 * ~6ms/edge word-boundary residual lives in the gap arithmetic, not here) — and a struck word
 * genuinely can be shorter than a frame ("a", "so"), so a frame floor would silently drop a
 * real mute back into the hole this pair exists to close. They get the float-noise floor
 * (`MIN_BAND`) instead.
 */
const significant = (bands: Band[]): Band[] => bands.filter(([a, b]) => b - a >= MIN_TRIM_DUR);

/** Merge touching/overlapping bands (sorted in, sorted out) and drop float noise. Consecutive
 *  same-flag specs are one contiguous piece of material as far as the record is concerned. */
function mergeBands(bands: Band[]): Band[] {
  const out: Band[] = [];
  for (const [a, b] of [...bands].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + EPS) last[1] = later(last[1], b);
    else out.push([a, b]);
  }
  return out.filter(([a, b]) => b - a >= MIN_BAND);
}

export function computeAppliedLanes(project: ResolvedProject, edits: Edit[]): AppliedLane[] {
  // A contiguous-run MERGE has no lanes, and must not be given fake ones. Coverage diffing
  // sees the surviving tau's span grow (reads as `restore`) and the absorbed taus' spans
  // vanish (reads as `cut`) — but nothing was restored and nothing was cut: the merged tau
  // plays byte-identical audio over the identical span. Left alone, those phantom lanes both
  // mislabelled the row ("merge — restore+cut 2.89s") and, because the recorder only reaches
  // for an explicit inverse when lanes are EMPTY, stole the revert and refused it with a
  // lane-shaped reason ("part of the span is audible again"). Returning [] here routes the op
  // to `invertContiguousMerge`, which is its real inverse.
  if (invertContiguousMerge(project, edits)) return [];
  const out: AppliedLane[] = [];
  for (const ed of edits) {
    if (ed.type !== "replaceTau") continue;
    const loc = locateTau(project, ed.tauId);
    if (!loc) continue;
    const a = loc.tau.audioSegment;
    const newTaus: TauSpec[] = ed.newTaus ?? [];
    const faded = Object.keys(a?.audioFades ?? {}).length + Object.keys(a?.videoFades ?? {}).length > 0;
    const trim = loc.comp ? (ed.trim ?? (faded ? false : undefined)) : undefined;
    const lane = { comp: loc.comp, track: loc.track, ...(trim !== undefined ? { trim } : {}) };

    if (a?.mediaRefId && a.offset != null && a.duration != null) {
      // Old tau is an audio clip: removed = old coverage − new same-ref coverage,
      // restored = new − old.
      const old: Band = [a.offset, asRef(a.offset + a.duration)]; // a clip's span on its own clock
      const sameRef = newTaus.filter((n) => n.mediaRefId === a.mediaRefId && n.offset != null && n.duration != null);
      // A BLOCKED piece still occupies its source coverage — it is muted, not removed — so it
      // counts as surviving audio here exactly like an audible one. Treating it as removed
      // would double-count it against the `mute` lane below and mis-shape the gap arithmetic.
      const newAudio: Band[] = sameRef
        .map((n) => [n.offset!, n.offset! + n.duration!] as Band)
        .sort((x, y) => x[0] - y[0]);
      const removed = subtractBands(old, newAudio);
      const restored = newAudio.flatMap((n) => subtractBands(n, [old]));

      // Length-preserving + a gain:0 no-media spacer present → the removed material was
      // silenced in place, not cut (the track-redact shape).
      const hasSpacer = newTaus.some((n) => isSpacer(n));
      const oldLen = renderedDuration(a);
      const newLen = newTaus.reduce((s, n) => s + renderedDuration(n), 0);
      const lengthPreserved = Math.abs(newLen - oldLen) < MIN_BAND;
      const removedKind: AppliedLane["kind"] = hasSpacer && lengthPreserved ? "silence" : "cut";

      // Pure single-edge move (trim in/out): one old interval, one new same-ref interval,
      // exactly one differing edge — record where that edge was.
      let beforeEdge: number | undefined;
      if (newAudio.length === 1) {
        const [nlo, nhi] = newAudio[0];
        const loMoved = Math.abs(nlo - old[0]) > EPS;
        const hiMoved = Math.abs(nhi - old[1]) > EPS;
        if (loMoved !== hiMoved) beforeEdge = loMoved ? old[0] : old[1];
      }

      // The FLAG diff, orthogonal to the geometry diff above. The old tau carries one
      // `isBlocked` for its whole span, so a flip is one-directional per edit: an audible tau
      // that gained blocked pieces was MUTED there; a blocked tau that gained audible pieces
      // was UNMUTED there. Read straight off the specs — no subtraction, hence no band-edge
      // slack (see `significant`).
      // Clipped to the OLD tau's own span, because a flip lane answers "which of the material
      // this tau already held changed state". Material the same edit brought back from outside
      // it is the `restore` lane's business, and letting it widen the flip band too would
      // double-count it — a redo would then re-mute a span the row also re-cuts.
      const flagged = (blocked: boolean): Band[] =>
        mergeBands(
          sameRef
            .filter((n) => (n.isBlocked === true) === blocked)
            .map((n) => [Math.max(old[0], n.offset!), Math.min(old[1], n.offset! + n.duration!)] as Band)
            .filter(([x, y]) => y - x > 0),
        );
      const oldBlocked = loc.tau.isBlocked === true;
      const muted = oldBlocked ? [] : flagged(true);
      const unmuted = oldBlocked ? flagged(false) : [];

      const removedSig = significant(removed);
      const restoredSig = significant(restored);
      if (removedSig.length > 0) {
        const removedLane: AppliedLane = { refId: a.mediaRefId, ...lane, kind: removedKind, bands: removedSig, beforeEdge };
        if (removedKind === "silence" && loc.track) {
          removedLane.host = { offset: a.offset, duration: a.duration };
          const trackWords = project.tracks.find((t) => t.mediaRef.id === a.mediaRefId)?.formattedWords ?? [];
          const words = trackClipWordsOrSlice(loc.tau, trackWords);
          // The band's words by the rule the split itself carves by (sliceFormattedWords: a word
          // straddling an edge goes to the side holding most of it), which is the rule the undo
          // checks this text against. A start-time rule left out a word that began a hair before
          // a snapped edge; the undo then found other words than recorded, fell back to the bare
          // words ending in "\n", and the re-joined clip kept that break mid-sentence.
          const sliced = removedSig.map(([b0, b1]) => sliceFormattedWords(words, refAsTrack(b0), b1 - b0)); // a track's clip
          removedLane.text = sliced.map((ws) => ws.map((w) => w.formatted + w.trailing).join(""));
          const track = project.tracks.find((t) => t.mediaRef.id === a.mediaRefId);
          const seq = track && project.sequences.find((sq) => sq.tracks.some((t) => t.mediaRef.id === a.mediaRefId));
          const pins = seq ? storedTrailingFor(seq, track.scene.timeline.superTau.taus, sliced.flat()) : [];
          if (pins.length > 0) removedLane.storedTrailing = pins;
          removedLane.clip = recordClip(loc.tau);
          const around = seq ? storedAroundFor(project.doc, seq, track.scene.timeline.superTau.taus, loc.tau.id, sliced.flat()) : undefined;
          if (around) removedLane.storedAround = around;
        }
        if (removedKind === "cut" && loc.comp) {
          removedLane.host = { offset: a.offset, duration: a.duration };
          removedLane.clip = recordClip(loc.tau);
        }
        out.push(removedLane);
      }
      if (restoredSig.length > 0) out.push({ refId: a.mediaRefId, ...lane, kind: "restore", bands: restoredSig, beforeEdge });
      if (muted.length > 0) {
        // a strike mutes part of a composition clip and splits it there: the undo unmutes the
        // pieces and joins them into the clip as it was, as for a cut
        const clipWas = loc.comp ? { host: { offset: a.offset, duration: a.duration }, clip: recordClip(loc.tau) } : {};
        out.push({ refId: a.mediaRefId, ...lane, kind: "mute", bands: muted, ...clipWas });
      }
      if (unmuted.length > 0) out.push({ refId: a.mediaRefId, ...lane, kind: "unmute", bands: unmuted });
    } else {
      // Old tau is a spacer. Two different shapes land here:
      //
      //  - the restore GESTURE shrinks/drops the spacer and the material it gives back
      //    appears as the NEIGHBOUR's own replaceTau (the audio clip grows) — recorded by
      //    the branch above, so there is nothing to add here.
      //
      //  - a redact's REVERT replaces the spacer ITSELF with the audio it displaced
      //    (revert.ts revertSilenceLane emits one replaceTau on the spacer tau). There is
      //    no neighbour edit, so this is the only place the restored material is visible.
      //    Dropping it left the revert row with no lanes at all — unrevertible by
      //    construction, which is what blocked redo of a redact.
      const byRef = new Map<string, Band[]>();
      for (const n of newTaus) {
        if (!n.mediaRefId || n.offset == null || n.duration == null) continue;
        byRef.set(n.mediaRefId, [...(byRef.get(n.mediaRefId) ?? []), [n.offset, plus(n.offset, n.duration)] as Band]);
      }
      for (const [refId, bands] of byRef) {
        out.push({ refId, ...lane, kind: "restore", bands: bands.sort((x, y) => x[0] - y[0]) });
      }
    }
  }
  return out;
}

// ─── the ops the lane model cannot describe ─────────────────────────────────

/**
 * The compensating batch for edits that touch no tau, captured from the PRE-EDIT project.
 *
 * `computeAppliedLanes` above derives what an edit did by diffing tau coverage, so an op
 * that replaces no tau yields nothing — and a row with no lanes is a hole in the log. Three
 * ops are in that class today (`apply-effects` → `setSceneEffects`, `create-composition` →
 * `addComposition`, the track-speaker-change-break fix → `setTrackTrailings`), and none has a
 * span to record; what they have is a PREVIOUS VALUE.
 * So they carry their inverse instead, stored on the row.
 *
 * Storing an inverse is the exception, not the pattern — see the never-precompute rule in
 * revert.ts. It holds here because both inverses address something STABLE (a `sceneId`, a
 * composition name) and neither depends on tau geometry, so no later edit can make the
 * stored payload mean something different. Anything span-shaped must go through `applied`
 * and be recomputed against the live document.
 *
 * Ops the lanes already describe contribute nothing — callers use this only when
 * `computeAppliedLanes` came back empty.
 */
export function computeInverseEdits(preProject: ResolvedProject, edits: Edit[]): Edit[] {
  const out: Edit[] = [];
  for (const ed of edits) {
    if (ed.type === "setTrackTrailings") {
      // names words by recording time + bare word, and the trailing each must have: stable,
      // and the undo refuses a word that has since moved or changed
      out.push(invertTrailings(ed));
    } else if (ed.type === "setSceneEffects") {
      // The scene's effects list as it stood before this edit. Cloned: the row is a durable
      // record and must not alias a doc node a later apply can replace under it.
      const prev = (preProject.doc.sequenceScenes ?? []).find((s) => s.id === ed.sceneId)?.effects ?? [];
      out.push({ type: "setSceneEffects", sceneId: ed.sceneId, effects: structuredClone(prev) });
    } else if (ed.type === "addComposition") {
      out.push({ type: "deleteComposition", compositionName: ed.name });
    } else if (ed.type === "setSequenceBreaks") {
      // Addressed by stored word (bare + times) and composition id: stable, no tau geometry.
      const breaks = invertSetSequenceBreaks(preProject, ed);
      if (breaks.length) out.push({ type: "setSequenceBreaks", sequenceMediaRefId: ed.sequenceMediaRefId, breaks });
    } else if (ed.type === "setSequenceWords") {
      // Every change held from → to, addressed by stored word and clip id: swapped
      out.push(invertSetSequenceWords(ed));
    }
  }
  const merges = invertContiguousMerge(preProject, edits);
  if (merges) out.push(...merges);
  return out;
}

/**
 * The inverse of a contiguous-run MERGE: re-split the surviving tau back into the taus it
 * absorbed. Needed because that op is invisible to the lane machinery — `computeAppliedLanes`
 * derives what an edit did by diffing tau COVERAGE, and a merge removes no duration and
 * silences nothing, so it yields zero lanes and would otherwise be unundoable.
 *
 * Returns ONE edit per RUN (a batch may collapse many runs at once — `lint --fix` does).
 * Each is one edit, not one per tau: the absorbed taus no longer exist after the merge,
 * so `replaceTau` against their ids would throw. Putting them back means replacing the
 * survivor with the whole original list — which is also why this is recognised as a batch
 * shape (one 1-for-1 replace plus N removals of taus that directly follow it) rather than
 * per-edit. Any other batch returns null and keeps the lane path.
 */
export function invertContiguousMerge(preProject: ResolvedProject, edits: Edit[]): Edit[] | null {
  const replaces = edits.filter((e): e is Extract<Edit, { type: "replaceTau" }> => e.type === "replaceTau");
  if (replaces.length !== edits.length || replaces.length < 2) return null;
  const heads = replaces.filter((e) => e.newTaus.length === 1);
  const drops = new Set(replaces.filter((e) => e.newTaus.length === 0).map((e) => e.tauId));
  if (heads.length === 0 || heads.length + drops.size !== replaces.length) return null;

  const out: Edit[] = [];
  const consumed = new Set<string>();
  for (const head of heads) {
    const timeline = findTimelineWith(preProject, head.tauId);
    if (!timeline) return null;
    const at = timeline.findIndex((t) => t.id === head.tauId);
    // walk forward while the successors are taus THIS batch drops — that is the run
    const run: Tau[] = [timeline[at]];
    for (let k = at + 1; k < timeline.length && drops.has(timeline[k].id); k++) {
      run.push(timeline[k]);
      consumed.add(timeline[k].id);
    }
    if (run.length < 2) return null;                       // a head with no absorbed taus: not a merge
    out.push({ type: "replaceTau", tauId: head.tauId, newTaus: run.map(tauToSpec) });
  }
  // every dropped tau must belong to exactly one run, else this batch is something else
  if (consumed.size !== drops.size) return null;
  return out;
}

/** The tau array of whichever timeline owns `tauId`. */
function findTimelineWith(project: ResolvedProject, tauId: string): Tau[] | null {
  for (const comp of project.compositions) if (comp.taus.some((t) => t.id === tauId)) return comp.taus;
  for (const track of project.tracks) {
    const taus = track.scene.timeline?.superTau?.taus ?? [];
    if (taus.some((t) => t.id === tauId)) return taus;
  }
  return null;
}

/** A tau as the TauSpec that would recreate it — text explicit, so the restore does not
 *  depend on carveText re-deriving it (which it would do from the WRONG source: the
 *  post-merge tau). Clone-free primitives only; the log is durable and must not alias. */
function tauToSpec(tau: Tau): TauSpec {
  const a = tau.audioSegment;
  return {
    mediaRefId: a?.mediaRefId,
    offset: a?.offset,
    duration: a?.duration,
    gain: a?.gain,
    speed: a?.speed,
    text: tau.text?.string ?? "",
    isBlocked: tau.isBlocked,
    suppressAutoMerge: a?.suppressAutoMerge,
    ...(tau.defaultSpeaker?.speakerId ? { defaultSpeakerId: tau.defaultSpeaker.speakerId } : {}),
  };
}

/**
 * Why a batch has no inverse worth storing — the DECLARED hole, stamped on the row so a
 * revert refuses with the real reason instead of "recorded before revert support".
 *
 * Only `deleteComposition` today, and the asymmetry is deliberate: creating a composition
 * inverts to deleting it (a name), but deleting one inverts to re-creating it, which needs
 * the entire composition payload. The action log is re-read, re-serialized and rewritten
 * WHOLE on every append, so parking hundreds of KB of comp specs in it would tax every
 * later edit to buy one redo of an op that is a single CLI command to re-run. Refuse and
 * say so.
 */
export function uninvertibleReason(edits: Edit[]): string | null {
  if (edits.some((e) => e.type === "deleteComposition")) {
    return "un-deleting a composition needs its whole payload, which is deliberately not stored — recreate the composition by re-running create-composition";
  }
  return null;
}

/**
 * A write changed the document and left the log unable to reverse it. Not a throw — the
 * write already succeeded and failing it after the fact helps nobody — but never silent
 * either: before this, a zero-lane op returned `[]` from the capture and no row was
 * written at all, so a whole class of edit (any future gain / effects / structural op)
 * could walk into the same hole with nothing anywhere to show for it.
 */
export function warnUninvertible(op: string, edits: Edit[]): void {
  const types = [...new Set(edits.map((e) => e.type))].join(", ") || "none";
  console.warn(
    `[uninvertible] ${op}: changed the document but produced no lanes and no inverse — nothing in History can reverse it (edit types: ${types})`,
  );
}

/** Map a sequence time to a track's source time, nudging inward off a seg boundary
 *  (a removed span's endpoint sits exactly at a cut edge, where `toSource` can read
 *  null). `insetSign` points toward the span's interior. */
function seqToTrackInset(segs: TrackSeg[], seqT: SeqT, insetSign: number): TrackT | null {
  for (const t of [seqT, plus(seqT, insetSign * 1e-3), plus(seqT, insetSign * 1e-2)]) {
    const s = seqToTrack(segs, t);
    if (s != null) return s;
  }
  return null;
}

/** The track-source projection of comp-cut bands: the track that PLAYS the first band's
 *  midpoint, and every band mapped onto its raw-source clock. Null unless one track maps
 *  all of them (a band spanning a speaker turn, or unmappable edge — falls back to the
 *  sequence-coordinate locator). */
function sourceAnchor(clocks: Map<TrackName, TrackSeg[]>, bands: Band[]): { track: TrackName; bands: TrackBand[] } | null {
  if (bands.length === 0) return null;
  // `bands` are comp-cut bands: spans on the cut clips' ref clock, the sequence.
  const mid0 = asSeq((bands[0][0] + bands[0][1]) / 2);
  for (const [track, segs] of clocks) {
    if (seqToTrack(segs, mid0) == null) continue;
    const out: TrackBand[] = [];
    let ok = true;
    for (const [a, b] of bands) {
      const sa = seqToTrackInset(segs, asSeq(a), +1);
      const sb = seqToTrackInset(segs, asSeq(b), -1);
      if (sa == null || sb == null || sb - sa < MIN_BAND) {
        ok = false;
        break;
      }
      out.push([sa, sb]);
    }
    if (ok) return { track, bands: out };
  }
  return null;
}

/** The comp-level lane kinds whose bands sit on the COMBINED-SEQUENCE clock and therefore
 *  need a source anchor: `cut` (the band is a gap) and the flag pair (the band addresses a
 *  comp tau by offset, and a spread renumbers those). `restore`/`silence` don't — see below. */
const SOURCE_ANCHORED = new Set<AppliedLane["kind"]>(["cut", "mute", "unmute"]);

/**
 * Attach a track-SOURCE anchor to every comp-level cut/mute/unmute lane, in place. Call with a
 * project that still PLAYS the affected material in its combined sequence — true right after a
 * comp-level cut or strike (both are comp-level; the sequence and the tracks are untouched),
 * which is exactly the `preProject` the lanes were computed against. Only these lanes on the
 * combined-sequence ref need it: track/silence lanes already live on their track's source
 * clock, and per-track comp refs (the duplicate-audio exception) are source-clocked too.
 * See `AppliedLane.src`.
 */
export function attachSourceAnchors(project: ResolvedProject, lanes: AppliedLane[]): void {
  // EVERY sequence's combined ref, each anchored only onto its own tracks: a comp playing
  // from two sequences has cut lanes on both clocks, and the narration
  // track's source at an interview lane's seconds is unrelated audio. (Was: sequences[0]
  // only, so a cut on the second sequence got no anchor and drifted under a later spread.)
  const seqRefIds = new Set<string>(project.sequences.map((sq) => sq.mediaRef.id));
  if (seqRefIds.size === 0) return;
  let clocks: Map<TrackName, TrackSeg[]> | null = null;
  let namesByRef: Map<string, Set<TrackName>> | null = null;
  for (const lane of lanes) {
    if (!SOURCE_ANCHORED.has(lane.kind) || !seqRefIds.has(lane.refId)) continue;
    if (!clocks) clocks = sceneClocks(project);
    if (!namesByRef) namesByRef = trackNamesByRef(project);
    const names = namesByRef.get(lane.refId);
    const own = names ? new Map([...clocks].filter(([name]) => names.has(name))) : clocks;
    const src = sourceAnchor(own, lane.bands);
    if (src) lane.src = src;
  }
}

/** Pad for cross-clock overlap tests (finding spans vs applied bands can sit on nearby
 *  clocks — raw label vs clip-ref; co-timed tracks make them near-identical). */
const OVERLAP_PAD = 0.25;

/**
 * The bands of one lane attributable to a set of spans. TRUE overlaps keep every match
 * (one finding's span can legitimately cover several applied bands — a redact split
 * around an existing gap); when nothing truly overlaps, only the single NEAREST band
 * within OVERLAP_PAD attaches (the cross-clock drift case). Pad-filtering here used to
 * attach a neighbouring batch cut 20–250ms away as well, so reverting one row restored
 * two spans — exactly the back-to-back filler runs revert exists to fine-tune.
 */
export function attributeBands(bands: Band[], spans: Band[]): Band[] {
  const exact = bands.filter((b) => spans.some((s) => b[0] < s[1] && b[1] > s[0]));
  if (exact.length > 0) return exact;
  let best: Band | null = null;
  let bestGap = OVERLAP_PAD;
  for (const b of bands) {
    for (const s of spans) {
      const gap = Math.max(s[0] - b[1], b[0] - s[1]);
      if (gap < bestGap) {
        bestGap = gap;
        best = b;
      }
    }
  }
  return best ? [best] : [];
}

/** What a finding says about where it is — each span on its own clock. */
export interface FindingSpans {
  rule: RuleName;
  speaker?: string;
  /** On the clock the rule files on (spanClockOfRule): `speaker`'s track time, or sequence time. */
  s0: number;
  s1: number;
  /** Track-time spans by track name. */
  raw?: Record<string, [number, number]>;
  /** A sequence-time span (tau-filler's cut span on the clip clock). */
  seq?: [number, number];
}

/**
 * The bands of ONE lane that belong to a finding, compared on the lane's own clock:
 *   - a track lane's bands are that track's time → the finding's span on that track;
 *   - a composition lane's bands are the clip clock, sequence time → the finding's
 *     sequence-time spans, and through the lane's track anchor (`src`) its track spans.
 * Sequence time and a track's time are the same number only until a spread offsets them
 * (185 s on a real episode), so a span is never held against a band on the other clock.
 *
 * Returns null when the finding carries NOTHING on this lane's clock (rows recorded before
 * `raw`) — the caller then falls back to the old any-span comparison rather than drop it.
 */
function bandsOnLaneClock(lane: AppliedLane, f: FindingSpans): Band[] | null {
  const ruleClock = spanClockOfRule(f.rule);
  const own = (pair: [number, number]): Band => [asRef(pair[0]), asRef(pair[1])];
  if (lane.track) {
    const spans: Band[] = [];
    const raw = f.raw?.[lane.track];
    if (raw) spans.push(own(raw));
    if (ruleClock === "track" && (!f.speaker || f.speaker === lane.track)) spans.push(own([f.s0, f.s1]));
    return spans.length > 0 ? attributeBands(lane.bands, spans) : null;
  }
  const seqSpans: Band[] = [];
  if (ruleClock === "seq") seqSpans.push(own([f.s0, f.s1]));
  if (f.seq) seqSpans.push(own(f.seq));
  const hit = new Set<Band>(seqSpans.length > 0 ? attributeBands(lane.bands, seqSpans) : []);
  // the anchor's bands run parallel to the lane's: band k was cut from src.bands[k]
  const anchor = lane.src && lane.src.bands.length === lane.bands.length ? f.raw?.[lane.src.track] : undefined;
  if (anchor && lane.src) {
    const picked = new Set(attributeBands(lane.src.bands, [own(anchor)]));
    lane.src.bands.forEach((b, k) => picked.has(b) && hit.add(lane.bands[k]));
  }
  if (seqSpans.length === 0 && !anchor) return null;
  return lane.bands.filter((b) => hit.has(b));
}

/** One lane narrowed to a finding's bands (its track anchor narrowed with it). */
function narrowLane(lane: AppliedLane, f: FindingSpans): AppliedLane | null {
  let bands = bandsOnLaneClock(lane, f);
  if (bands == null) {
    // nothing on this lane's clock: the pre-`raw` comparison, every span against every band
    const any: Band[] = [[asRef(f.s0), asRef(f.s1)]];
    if (f.seq) any.push([asRef(f.seq[0]), asRef(f.seq[1])]);
    for (const r of Object.values(f.raw ?? {})) any.push([asRef(r[0]), asRef(r[1])]);
    bands = attributeBands(lane.bands, any);
  }
  if (bands.length === 0) return null;
  if (bands.length === lane.bands.length) return lane;
  const keep = new Set(bands);
  const src = lane.src && lane.src.bands.length === lane.bands.length ? { track: lane.src.track, bands: lane.src.bands.filter((_b, k) => keep.has(lane.bands[k])) } : lane.src;
  return { ...lane, bands, ...(src ? { src } : {}) };
}

/** The lanes (narrowed to their matching bands) that belong to ONE finding; empty when none do. */
export function lanesOfFinding(lanes: AppliedLane[], f: FindingSpans): AppliedLane[] {
  return lanes.map((l) => narrowLane(l, f)).filter((l): l is AppliedLane => l != null);
}

/**
 * The subset of applied lanes attributable to ONE resolved finding (lanesOfFinding).
 * Falls back to ALL lanes when nothing attaches on any lane — record generously; the
 * revert-time guard consults the live doc anyway.
 */
export function lanesForFinding(lanes: AppliedLane[], f: FindingSpans): AppliedLane[] {
  const out = lanesOfFinding(lanes, f);
  return out.length > 0 ? out : lanes;
}
