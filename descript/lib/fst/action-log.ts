/**
 * fst/action-log.ts — the applied-edit capture for the action log (edit-history slice 0).
 *
 * The resolved log records WHAT FINDING an edit cleared; revert (slice 3) needs WHAT THE
 * EDIT ACTUALLY DID — the applied per-lane bands (a cut's applied band differs from the
 * finding span when the two-signal seam upgrade shifted it). The doc no longer says so
 * later, so they are captured at write time from the pre-edit doc.
 *
 * Capture derives from the exact `Edit[]` batch that applyEdits ran — the coverage
 * difference between each replaced tau's old audio interval and its newTaus — so it can
 * never drift from the builders: whatever any builder (single cut, remove-pool batch,
 * range delete, redact, restore, trim) produced, the recorded bands are what applied.
 */

import { swapped } from "../store/swap-parts.js";
import { asRef, between, earlier, later, plus, refAsSeq, refAsTrack, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import { spanClockOfRule } from "../lint/finding-span.js";
import { isMarkerComponent, type ResolvedProject, type ResolvedTrack, type Tau, type TrackTau } from "../types.js";
import type { Edit, TauSpec, StoredAround, StoredTrailing } from "../store/types.js";
import { invertTrailings, isRecordingSpec } from "../store/types.js";
import { storedTrailingFor } from "../store/partial-rebuild.js";
import { storedAroundFor } from "../store/stored-around.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import { trackClipWordsOrSlice } from "../resolve-formatted-words.js";
import { MIN_TRIM_DUR } from "./edits.js";
import { anchoredComponents, anchorsMovedOff, goesWithLastClip, type StoodAt, type WentWith } from "../store/anchors.js";
import { clipAt, trackOfScene, trackSpeakerName } from "../address.js";
import { DocIds } from "../doc-ids.js";
import { invertSetSequenceBreaks } from "../sequence-breaks.js";
import { invertSetSequenceWords } from "../sequence-words.js";
import { sequencesOf } from "../audio/sequence-of.js";
import type { OneTimeline } from "../place.js";
import { seqToTrack } from "../audio/track-clock.js";
import { asTrackTau, holdsSpan, outOf, playsInstant, renderedDuration, SAME, segAt, srcOf, trackPlaces, trackSlots, type TrackSeg } from "../coordinate-clock.js";
import type { TrackWord } from "../text-layer.js";
import { isSpacer } from "../spacer.js";
import { endingOf, isBlank } from "../text-of-clip.js";
import { laneComp, laneTrack } from "./lane-home.js";
import { endsOn, type TrackEnds } from "./track-ends.js";
import type { RuleName } from "../lint/rule-names.js";
import type { None } from "../none.js";
import { asTrackName, type TrackName } from "../id-types.js";

/** [start, end] on a lane's source (ref) clock: a composition's clips are on a sequence's or a track's,
 *  a track's on its own. */
export type Band<T extends RefT = RefT> = [T, T];
/** [start, end] in TRACK time — a position in one speaker's recording, which no edit moves. */
export type TrackBand = Band<TrackT>;

/** Which way a lane's audio went:
 *  cut     — removed from the lane (output shortens)
 *  silence — silenced in place (a gain:0 spacer holds the length)
 *  restore — became audible (a trim outward, the restore gesture, an undo)
 *  mute    — still there but flagged `isBlocked` (apply-strikes); unmute: the flag cleared
 *
 * A mute is a flag change, not a geometry change: nothing moves. A strike row normally carries both a
 * `mute` and a `cut`: the inter-word gaps its re-split dropped are real removals, which an undo must
 * put back too (without the mute lane it restored the gaps and left the speech muted). */
export type LaneKind = "cut" | "silence" | "restore" | "mute" | "unmute";

interface LaneBase<T extends RefT> {
  /** audioSegment.mediaRefId of the edited clip — the clock the bands live on. */
  refId: string;
  bands: Band<T>[];
}

/** Made on a composition's clip. */
interface OnComp {
  /** Its name; absent only when the composition has none. */
  comp?: string;
  track?: undefined;
  /** A clip with fades: did the edit move the clip's edges (true, a trim, which keeps
   *  their fades) or cut (false)? Undo and redo write the same kind of edit. Absent where there was
   *  no fade, and on rows recorded before 2026-12-22, when every cut at an edge kept the fade. */
  trim?: boolean;
}

/** What else a cut changed in the composition. Absent on rows recorded before 2026-12-23. */
interface AroundCut {
  /** The components that sat on words it took (a heading, a card, a layer), and at which character
   *  of the clip's text: they went to the nearest word left, which cannot say where they were. */
  anchors?: StoodAt[];
  /** The clip's text: the words that come back take their spelling and the breaks after them from it,
   *  where the sequence's words, the only other copy, can have others. */
  said?: string;
  /** A clip taken whole: the clip it stood before (null = the end). Older rows' undo grows the clip
   *  next to it over the span. */
  before?: string | null;
  /** The clips between those two, which the same write took: undone a row at a time, it stands before the
   *  first of them that is back. Absent when there are none, and on rows recorded before 2026-12-24. */
  ahead?: string[];
  /** Taken with the composition's last clip: what stood on any of them. On one lane of the write. Absent on
   *  rows recorded before 2026-12-24, whose undo gives back the clips alone. */
  wentWith?: WentWith;
}

/** Audio given back to a composition: whose it is again. */
interface GivenTo {
  /** The clip that has it once the write is done, and its span: taking it away again goes by that. A composition
   *  can play the same stretch in two clips. Absent on rows recorded before 2026-12-26. */
  to?: { id: string; offset: RefT; duration: number };
}

/** Made on a track's clip. */
interface OnTrack {
  track: TrackName;
  comp?: undefined;
  trim?: undefined;
}

/** The clip the edit split, as it was, so that undoing it can join the pieces into THAT clip. */
interface SplitClip<T extends RefT> {
  /** Its span to the last bit: `end - offset` is not always the duration it had (37.6 comes back
   *  37.599999999999994). The app's roll-up truncates each clip's duration to whole tenths of
   *  a second to lay out its energy, so one clip a hair short moves every later energy sample
   *  on the track by 0.1 s there, and the self-check (lib/fst/run-check.ts) compares durations
   *  bit for bit. */
  host?: { offset: T; duration: number };
  /** Its id and every field but its text (the pieces the undo joins carry the text back): gain, speed,
   *  the mute flag, effects, the speaker (lib/fst/rejoin.ts). Absent on rows recorded before
   *  2026-12-19, whose undo leaves the pieces flush. */
  clip?: RecordedClip;
}

/**
 * Track-SOURCE anchor for a composition's cut (fillers, continuers, comp silence-trim,
 * delete-range) or mute/unmute (apply-strikes). The lane's bands live on the
 * COMBINED-SEQUENCE clock, which shifts under any length-changing edit before them (a spread).
 * `src` is the same span mapped down to the immutable raw-source clock of the speaking track, the
 * position in the original recording, which never moves. Revert re-projects it onto the CURRENT
 * sequence, so a cut stays revertible however far the sequence has drifted since. Attached by
 * `attachSourceAnchors`; absent when the span couldn't be mapped (falls back to the
 * sequence-coordinate locator). A track's own lanes are already source-clocked.
 */
interface Anchored {
  src?: { track: TrackName; bands: TrackBand[] };
  /** Where the ends of the bands were on every track (track-ends.ts), and those of the clip it was made in
   *  (`SplitClip.host`). Absent on rows recorded before 2026-12-26, whose undo goes by `src`. */
  ends?: { track: TrackName; bands: TrackEnds[]; host?: TrackEnds }[];
}

/** What silencing a track's words dropped with them. */
interface SilencedWords {
  /** The transcript text each band held, one string per band, exactly as the track had it
   *  (punctuation, capitals, the break after it). The only other copy of the words is the recording's
   *  raw alignment, which has none of the formatting: the undo puts THIS back. Absent on
   *  rows recorded before 2026-12-18, which restore the bare words. */
  text?: string[];
  /** The words it cut through that neither a band nor a clip left beside one holds (each has under half), as the
   *  track had them, by where they start. Absent when there are none, and on rows recorded before 2026-12-24,
   *  whose undo has the recording's bare word. */
  split?: { at: TrackT; text: string }[];
  /** What the sequence's STORED combined text had after each word the silence removed and after the
   *  stored word just before them (lib/store/types.ts, StoredTrailing). The undo's rebuild gives those
   *  words this trailing back, not the track's: the stored text can lack a paragraph break the track
   *  text has, and a restored word would otherwise come back with the break. Absent on rows recorded
   *  before 2026-12-19, whose undo takes the track's trailing for them (the self-check reports the
   *  difference). */
  storedTrailing?: StoredTrailing[];
  /** On an undo's row: what stood between a silence and the word before it (`was`), where putting back the
   *  clip there gave that word another ending (`left`). A redo makes it `was` again while it is still `left`:
   *  a break set since is not its to take. Absent when the undo changed none, and before 2026-12-24. */
  parted?: { at: TrackT; was: string; left: string }[];
}

/** A clip beside a silence, as it was. `ends`: what followed its last word. */
interface Beside {
  id: string;
  duration: number;
  ends: string;
}
const besideOf = (t: Tau): Beside => ({ id: t.id, duration: t.audioSegment?.duration ?? 0, ends: endingOf(t.text.string) });

/** Silences side by side on a track, as they were: between the clips of the lane's recording that end and start
 *  at these places in it. No place is the track's start or end. */
export interface SilentRun {
  from?: TrackT;
  to?: TrackT;
  silences: RecordedClip[];
  /** Those two clips: a silence given back in part grows one of them. */
  before?: Beside;
  after?: Beside;
}

/** What a silence and its opposite, audio given back, both change besides the words. */
interface AroundSilence {
  /** The silences it made, grew, cut or took, as they were: which it was, and how many, no edit that gives the
   *  time back can know. Absent when it touched none, and on rows recorded before 2026-12-24, whose undo
   *  leaves silence of the same length with other ids. */
  silences?: SilentRun[];
  /** What the sequence held around the change that no merge writes back by itself
   *  (StoredAround: the alignmentSource runs over the clips it changed, and the text of the
   *  composition clips near them). The undo's rebuild puts it back where the words are again the ones
   *  it was recorded over. Absent on rows recorded before 2026-12-19 (a restore's: 2026-12-24). */
  storedAround?: StoredAround;
}

/** One member per kind, so that ruling kinds out one by one narrows. */
type OfKind<K extends LaneKind, L> = K extends LaneKind ? L & { kind: K } : never;

/** A composition's cut or strike. */
export type CompCutLane = OfKind<"cut" | "mute", LaneBase<RefT> & OnComp & Anchored & SplitClip<RefT> & AroundCut & None<keyof SilencedWords | keyof AroundSilence>>;
export type CompUnmuteLane = LaneBase<RefT> & OnComp & Anchored & GivenTo & None<keyof SplitClip<RefT> | keyof SilencedWords | keyof AroundSilence | keyof AroundCut> & { kind: "unmute" };
/** Audio given to a composition: by growing a clip (which is recorded, since 2026-12-23), or as one of its own. */
export type CompRestoreLane = LaneBase<RefT> & OnComp & Anchored & SplitClip<RefT> & GivenTo & Pick<AroundCut, "said"> & None<keyof SilencedWords | keyof AroundSilence | "anchors" | "before"> & { kind: "restore" };
/** The log cannot take it back. */
export type CompSilenceLane = LaneBase<RefT> & OnComp & None<keyof Anchored | keyof SplitClip<RefT> | keyof SilencedWords | keyof AroundSilence | keyof AroundCut> & { kind: "silence" };
/** A redact. */
export type TrackSilenceLane = LaneBase<TrackT> & OnTrack & SplitClip<TrackT> & SilencedWords & AroundSilence & None<keyof Anchored | keyof AroundCut> & { kind: "silence" };
/** Audio given back to a track: the undo of a redact, or a silence dragged shorter. */
export type TrackRestoreLane = LaneBase<TrackT> & OnTrack & AroundSilence & None<keyof Anchored | keyof SplitClip<RefT> | keyof SilencedWords | keyof AroundCut> & { kind: "restore" };
/** The rest a track's clip can have had done to it; the log cannot take the cut back. */
export type TrackPlainLane = OfKind<"cut" | "mute" | "unmute", LaneBase<TrackT> & OnTrack & None<keyof Anchored | keyof SplitClip<RefT> | keyof SilencedWords | keyof AroundCut | keyof AroundSilence>>;

/** What one applied `replaceTau` (or `restoreTaus`) did to one lane, on that lane's source clock: a composition's clip or
 *  a track's (told apart by `track`), and what each kind of change needs to be taken back. */
export type AppliedLane = CompCutLane | CompUnmuteLane | CompRestoreLane | CompSilenceLane | TrackSilenceLane | TrackRestoreLane | TrackPlainLane;

/** A composition clip as it stood before a cut, without its text: `AppliedLane.clip`. */
export type RecordedClip = NonNullable<TauSpec["clip"]>;

/** The clip without its text (its text's attributes kept when it has any, and the text of a clip
 *  with no words, which can be a paragraph's end). */
export function recordClip(t: Tau): RecordedClip {
  const { text, ...rest } = structuredClone(t);
  return {
    ...rest,
    ...(text?.attributes?.length ? { attributes: text.attributes } : {}),
    ...(text && isBlank(text.string) ? { blank: text.string } : {}),
  };
}

const EPS = 1e-6;
/** Bands thinner than this are float noise, not edits. */
const MIN_BAND = 0.001;

/** a − bs (interval subtraction), bs sorted or not. */
export function subtractBands<T extends RefT>(a: Band<T>, bs: Band<T>[]): Band<T>[] {
  let keep: Band<T>[] = [a];
  for (const b of bs) {
    const next: Band<T>[] = [];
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
const significant = <T extends RefT>(bands: Band<T>[]): Band<T>[] => bands.filter(([a, b]) => b - a >= MIN_TRIM_DUR);

/** Merge touching/overlapping bands (sorted in, sorted out) and drop float noise. Consecutive
 *  same-flag specs are one contiguous piece of material as far as the record is concerned. */
function mergeBands<T extends RefT>(bands: Band<T>[]): Band<T>[] {
  const out: Band<T>[] = [];
  for (const [a, b] of [...bands].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + EPS) last[1] = later(last[1], b);
    else out.push([a, b]);
  }
  return out.filter(([a, b]) => b - a >= MIN_BAND);
}

/** Where a span that ends here ends, when one of these clips of the recording starts there: at its start. Offset
 *  and duration added up can miss that number by a last bit, and a redo would then cut there. */
const endAmong = (clips: readonly ({ mediaRefId?: string; offset?: RefT } | undefined)[], refId: string, end: RefT): RefT =>
  clips.find((n) => n?.mediaRefId === refId && n.offset != null && Math.abs(n.offset - end) < 1e-9)?.offset ?? end;

/** What replacing a clip with these pieces did to its audio, on the clip's clock; null for a spacer.
 *  `next`: the clip after it. `intoGap`: the time it lost went to the silence beside it. */
function clipChange<T extends RefT>(tau: Tau<T>, next: Tau | undefined, newTaus: TauSpec[], intoGap = false) {
  const a = tau.audioSegment;
  if (!a?.mediaRefId || a.offset == null || a.duration == null) return null;
  // Old tau is an audio clip: removed = old coverage − new same-ref coverage,
  // restored = new − old.
  const refId = a.mediaRefId, endOf = (end: RefT) => endAmong([next?.audioSegment, ...newTaus], refId, end);
  const old: Band<T> = [a.offset, endOf(plus(a.offset, a.duration)) as T]; // a clip's span on its own clock
  // a piece of the same recording is on the clip's clock
  const sameRef = newTaus.flatMap((n) =>
    n.mediaRefId === a.mediaRefId && n.offset != null && n.duration != null ? [{ blocked: (n.isBlocked ?? n.clip?.isBlocked) === true, span: [n.offset, endOf(plus(n.offset, n.duration))] as Band<T> }] : [],
  );
  // A BLOCKED piece still occupies its source coverage — it is muted, not removed — so it
  // counts as surviving audio here exactly like an audible one. Treating it as removed
  // would double-count it against the `mute` lane below and mis-shape the gap arithmetic.
  const newAudio = sameRef
    .map((n) => n.span)
    .sort((x, y) => x[0] - y[0]);
  const removed = significant(subtractBands(old, newAudio));
  const restored = newAudio.flatMap((n) => subtractBands(n, [old]));

  // Length-preserving + a gain:0 no-media spacer present → the removed material was
  // silenced in place, not cut (the track-redact shape).
  const hasSpacer = newTaus.some((n) => isSpacer(n));
  const oldLen = renderedDuration(a);
  const newLen = newTaus.reduce((s, n) => s + renderedDuration(n), 0);
  const lengthPreserved = Math.abs(newLen - oldLen) < MIN_BAND;
  const silenced = (hasSpacer && lengthPreserved) || intoGap;

  // The FLAG diff, orthogonal to the geometry diff above. The old tau carries one
  // `isBlocked` for its whole span, so a flip is one-directional per edit: an audible tau
  // that gained blocked pieces was MUTED there; a blocked tau that gained audible pieces
  // was UNMUTED there. Read straight off the specs — no subtraction, hence no band-edge
  // slack (see `significant`).
  // Clipped to the OLD tau's own span, because a flip lane answers "which of the material
  // this tau already held changed state". Material the same edit brought back from outside
  // it is the `restore` lane's business, and letting it widen the flip band too would
  // double-count it — a redo would then re-mute a span the row also re-cuts.
  const flagged = (blocked: boolean): Band<T>[] =>
    mergeBands(
      sameRef
        .filter((n) => n.blocked === blocked)
        .map((n) => [later(old[0], n.span[0]), earlier(old[1], n.span[1])] as Band<T>)
        .filter(([x, y]) => y - x > 0),
    );
  const oldBlocked = tau.isBlocked === true;
  const muted = oldBlocked ? [] : flagged(true);
  const unmuted = oldBlocked ? flagged(false) : [];

  // a clip taken whole is recorded however short it was
  return { refId: a.mediaRefId, removed: newTaus.length === 0 ? [old] : removed, restored: significant(restored), muted, unmuted, silenced, left: sameRef.map((n) => n.span), host: { offset: a.offset, duration: a.duration } };
}

/** What a change to this clip of a track must keep of the silences and the sequence around it. `changed`: the
 *  clips the batch edits. `gone`: the words it takes. */
function aroundSilence(project: ResolvedProject, track: ResolvedTrack, index: number, changed: ReadonlySet<string>, refId: string, gone?: readonly TrackWord[]): AroundSilence {
  const { taus } = track.scene.timeline.superTau, silent = (i: number) => isSpacer(taus[i]?.audioSegment);
  const runs: [number, number][] = [];
  for (const at of silent(index) ? [index] : [index - 1, index + 1]) {
    if (!silent(at)) continue;
    let [l, r] = [at, at];
    while (silent(l - 1)) l--;
    while (silent(r + 1)) r++;
    if (taus.slice(l, r + 1).some((t) => changed.has(t.id))) runs.push([l, r]);
  }
  const silences = runs.flatMap(([l, r]): SilentRun[] => {
    const [before, after] = [taus[l - 1], taus[r + 1]], [a, b] = [before?.audioSegment, after?.audioSegment];
    if ([before, after].some((t) => t && t.audioSegment?.mediaRefId !== refId)) return [];
    return [{ ...(a ? { from: plus(a.offset, a.duration), before: besideOf(before) } : {}), ...(b ? { to: b.offset, after: besideOf(after) } : {}), silences: taus.slice(l, r + 1).map(recordClip) }];
  });
  const seq = project.sequences.find((sq) => sq.tracks.includes(track));
  const places = trackPlaces(taus), own = places[index];
  let around: StoredAround | undefined;
  if (seq && gone) {
    const slot = trackSlots(taus).find((x) => x.kind === "audio" && x.tau.id === own.tau.id);
    if (slot?.kind === "audio") {
      const at = (t: TrackT) => outOf(slot.seg, t);
      const where: [SeqT, SeqT] = gone.length > 0 ? [at(gone.map((w) => w.startTime).reduce(earlier)), at(gone.map((w) => w.endTime).reduce(later))] : [own.start, own.end];
      // the sequence has a word the clip starts inside from the clip's start on
      around = storedAroundFor(project, seq, [own.start, own.end], where, gone.map((w) => later(at(w.startTime), own.start)));
    }
  } else if (seq && runs.length > 0) {
    // the clips on both sides are one again, or two
    const [first, last] = [Math.min(index, ...runs.map(([l]) => l)), Math.max(index, ...runs.map(([, r]) => r))];
    around = storedAroundFor(project, seq, [(places[first - 1] ?? places[first]).start, (places[last + 1] ?? places[last]).end], [places[runs[0][0]].start, places[runs[runs.length - 1][1]].end], []);
  }
  return { ...(silences.length > 0 ? { silences } : {}), ...(around ? { storedAround: around } : {}) };
}

/** The words silencing these bands of a track's clip drops, and what the sequence stored about them. `left`: the
 *  pieces of the clip that are. */
function silencedWords(project: ResolvedProject, track: ResolvedTrack, tau: TrackTau, bands: TrackBand[], left: TrackBand[]): { said: SilencedWords; gone: TrackWord[] } {
  const words = trackClipWordsOrSlice(tau, track.formattedWords);
  // The band's words by the rule the split itself carves by (sliceFormattedWords: a word
  // straddling an edge goes to the side holding most of it), which is the rule the undo
  // checks this text against. A start-time rule left out a word that began a hair before
  // a snapped edge; the undo then found other words than recorded, fell back to the bare
  // words ending in "\n", and the re-joined clip kept that break mid-sentence.
  const inside = ([b0, b1]: TrackBand) => sliceFormattedWords(words, b0, b1 - b0);
  const sliced = bands.map(inside);
  const held = new Set([...sliced, ...left.map(inside)].flat());
  const split = words.filter((w) => !held.has(w));
  const gone = [...sliced.flat(), ...split];
  const seq = project.sequences.find((sq) => sq.tracks.includes(track));
  const pins = seq ? storedTrailingFor(seq, track.scene.timeline.superTau.taus, gone) : [];
  const said = {
    text: sliced.map((ws) => ws.map((w) => w.formatted + w.trailing).join("")),
    ...(split.length > 0 ? { split: split.map((w) => ({ at: w.startTime, text: w.formatted + w.trailing })) } : {}),
    ...(pins.length > 0 ? { storedTrailing: pins } : {}),
  };
  return { said, gone };
}

/** Note on the silences an undo makes the endings it changes beside them (`parted`): it gives the clip before a
 *  silence the one the row being undone recorded (`SilentRun.before`). `lanes`: the undo's own, on `project`. */
export function notePartings(project: ResolvedProject, lanes: readonly AppliedLane[], undone: readonly AppliedLane[]): void {
  for (const lane of lanes) {
    if (lane.kind !== "silence" || lane.track === undefined || !lane.host) continue;
    const track = laneTrack(project, lane), { host, clip } = lane;
    const tau = track?.scene.timeline.superTau.taus.find((t) => t.id === clip?.id);
    if (!track || !tau) continue;
    const words = trackClipWordsOrSlice(tau, track.formattedWords);
    const runs = undone.flatMap((l) => (l.track === lane.track && l.refId === lane.refId && l.silences) || []);
    const parted = lane.bands.flatMap(([at]) => {
      const left = runs.find((r) => r.from !== undefined && Math.abs(r.from - at) < SAME)?.before?.ends;
      const was = at > host.offset ? sliceFormattedWords(words, host.offset, at - host.offset).at(-1)?.trailing : undefined;
      return left !== undefined && was !== undefined && left !== was ? [{ at, was, left }] : [];
    });
    if (parted.length > 0) lane.parted = parted;
  }
}

/** Note on the audio an undo gave back which clip of `after` has it (`GivenTo`): the undo joins the pieces again
 *  into the clip the row being undone recorded, whichever piece it put the audio beside. */
export function noteOwners(after: ResolvedProject, lanes: readonly AppliedLane[], undone: readonly AppliedLane[]): void {
  const recorded = new Set(undone.flatMap((l) => (l.track === undefined && l.clip ? [l.clip.id] : [])));
  for (const lane of lanes) {
    if (lane.track !== undefined || (lane.kind !== "restore" && lane.kind !== "unmute")) continue;
    const taus = laneComp(after, lane)?.composition.timeline.superTau.taus ?? [];
    const has = taus.flatMap(({ id, audioSegment: a }) => (a?.mediaRefId === lane.refId && lane.bands.every(([b0, b1]) => holdsSpan(a, b0, b1, EPS)) ? [{ id, offset: a.offset, duration: a.duration }] : []));
    const its = has.find((c) => c.id === lane.to?.id) ?? has.find((c) => recorded.has(c.id)) ?? (has.length === 1 ? has[0] : undefined);
    if (its) lane.to = its;
  }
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
  const changed = new Set(edits.flatMap((e) => (e.type === "replaceTau" ? [e.tauId] : [])));
  /** of a composition that loses clips whole: the lane of the last of them */
  const whole = new Map<string, CompCutLane>();
  const taken = new Set(edits.flatMap((e) => (e.type === "replaceTau" && e.newTaus.length === 0 ? [e.tauId] : [])));
  // A track whose silences grew by what its clips lost plays as long as before: nothing was cut out of it.
  const grown = new Map<string, { all: number; gaps: number }>();
  for (const ed of edits) {
    const at = ed.type === "replaceTau" ? clipAt(project, ed.tauId) : undefined;
    if (ed.type !== "replaceTau" || !at || "reason" in at || at.addr.on !== "track") continue;
    const by = ed.newTaus.reduce((s, n) => s + renderedDuration(n), 0) - renderedDuration(at.tau.audioSegment);
    const sum = grown.get(at.addr.id) ?? { all: 0, gaps: 0 };
    grown.set(at.addr.id, { all: sum.all + by, gaps: sum.gaps + (isSpacer(at.tau.audioSegment) ? by : 0) });
  }
  const keepsLength = new Set([...grown].flatMap(([id, by]) => (by.gaps > MIN_BAND && Math.abs(by.all) < MIN_BAND ? [id] : [])));
  for (const ed of edits) {
    if (ed.type === "restoreTaus") {
      const comp = project.doc.compositions.find((c) => c.id === ed.compositionId)?.name;
      for (const { mediaRefId: refId, offset, duration, clip } of ed.newTaus) out.push({ refId, comp, kind: "restore", bands: [[offset, plus(offset, duration)]], ...(clip ? { to: { id: clip.id, offset, duration } } : {}) });
    }
    if (ed.type !== "replaceTau") continue;
    const clip = clipAt(project, ed.tauId);
    if ("reason" in clip) continue;
    const { addr } = clip;
    const track = addr.on === "track" ? trackOfScene(project, addr.id) : undefined;
    if (addr.on === "track" && !track) continue;
    // A track with no voice falls back to its media ref id here, so a lane's `track` is not
    // always a name: sceneClocks keys that track `track<idx>` (trackMeta), not by this id.
    const onTrack = track && { track: trackSpeakerName(project, track) ?? asTrackName(track.mediaRef.id) };
    const newTaus: TauSpec[] = ed.newTaus ?? [];
    const next: Tau | undefined = clip.taus[clip.index + 1];
    let audio: boolean;
    if (track && onTrack) {
      const lane = onTrack, tau = asTrackTau(clip.tau);
      const c = clipChange(tau, next, newTaus, keepsLength.has(addr.id));
      audio = c !== null;
      if (c) {
        const { refId, removed, restored, muted, unmuted, host } = c;
        if (removed.length > 0 && c.silenced) {
          const { said, gone } = silencedWords(project, track, tau, removed, c.left);
          out.push({ refId, ...lane, kind: "silence", bands: removed, host, clip: recordClip(tau), ...said, ...aroundSilence(project, track, clip.index, changed, refId, gone) });
        } else if (removed.length > 0) out.push({ refId, ...lane, kind: "cut", bands: removed });
        if (restored.length > 0) out.push({ refId, ...lane, kind: "restore", bands: restored, ...aroundSilence(project, track, clip.index, changed, refId) });
        if (muted.length > 0) out.push({ refId, ...lane, kind: "mute", bands: muted });
        if (unmuted.length > 0) out.push({ refId, ...lane, kind: "unmute", bands: unmuted });
      }
    } else {
      const { tau } = clip, a = tau.audioSegment;
      const faded = Object.keys(a?.audioFades ?? {}).length + Object.keys(a?.videoFades ?? {}).length > 0;
      const trim = ed.trim ?? (faded ? false : undefined);
      const lane = { comp: clip.name, ...(trim !== undefined ? { trim } : {}) };
      const c = clipChange(tau, next, newTaus);
      audio = c !== null;
      if (c) {
        const { refId, removed, restored, muted, unmuted, host } = c;
        const timeline = project.doc.compositions.find((x) => x.id === addr.id)?.timeline;
        const moved = timeline && removed.length + muted.length > 0 ? anchorsMovedOff(project, timeline, addr, tau, c.left) : [];
        const around = moved.length > 0 ? { anchors: moved } : {};
        const after = clip.taus.slice(clip.index + 1), stays = after.findIndex((t) => !taken.has(t.id)), ahead = after.slice(0, stays < 0 ? undefined : stays).map((t) => t.id);
        const gone = newTaus.length === 0 && { before: after[stays]?.id ?? null, ...(ahead.length > 0 ? { ahead } : {}) };
        if (removed.length > 0 && c.silenced) out.push({ refId, ...lane, kind: "silence", bands: removed });
        else if (removed.length > 0) {
          const cut: CompCutLane = { refId, ...lane, kind: "cut", bands: removed, host, clip: recordClip(tau), said: tau.text.string, ...around, ...gone };
          out.push(cut);
          if (gone && ahead.length <= (whole.get(addr.id)?.ahead?.length ?? Infinity)) whole.set(addr.id, cut);
        }
        if (restored.length > 0) {
          const from = restored.map(([a]) => a).reduce(earlier, host.offset), end = restored.map(([, b]) => b).reduce(later, plus(host.offset, host.duration));
          out.push({ refId, ...lane, kind: "restore", bands: restored, host, clip: recordClip(tau), said: tau.text.string, to: { id: tau.id, offset: from, duration: end - from } });
        }
        // a strike mutes part of a composition clip and splits it there: the undo unmutes the
        // pieces and joins them into the clip as it was, as for a cut
        if (muted.length > 0) out.push({ refId, ...lane, kind: "mute", bands: muted, host, clip: recordClip(tau), said: tau.text.string, ...(removed.length > 0 ? {} : around) });
        if (unmuted.length > 0) out.push({ refId, ...lane, kind: "unmute", bands: unmuted, to: { id: tau.id, ...host } });
      }
    }
    if (!audio) {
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
        byRef.set(n.mediaRefId, [...(byRef.get(n.mediaRefId) ?? []), [n.offset, endAmong([next?.audioSegment, ...newTaus], n.mediaRefId, plus(n.offset, n.duration))] as Band]);
      }
      for (const [refId, bands] of byRef) {
        bands.sort((x, y) => x[0] - y[0]);
        out.push(!track || !onTrack ? { refId, comp: clip.name, ...(ed.trim !== undefined ? { trim: ed.trim } : {}), kind: "restore", bands } : { refId, ...onTrack, kind: "restore", bands: bands.map(([x, y]) => [refAsTrack(x), refAsTrack(y)]), ...aroundSilence(project, track, clip.index, changed, refId) });
      }
    }
  }
  for (const [id, lane] of whole) {
    const comp = project.doc.compositions.find((x) => x.id === id);
    const wentWith = comp?.timeline.superTau.taus.every((t) => taken.has(t.id)) ? goesWithLastClip(project.doc, comp) : undefined;
    if (wentWith) lane.wentWith = wentWith;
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
    } else if (ed.type === "setMarkerTexts") {
      const comp = preProject.doc.compositions.find((c) => c.id === ed.compositionId);
      const was = new Map((comp?.timeline.noAudioTrack?.components ?? []).flatMap((c) => (isMarkerComponent(c) ? [[c.id, c.text] as const] : [])));
      const texts = ed.texts.flatMap(({ id, text }) => { const old = was.get(id); return old === undefined ? [] : [{ id, text: old, from: text }]; });
      if (texts.length) out.push({ type: "setMarkerTexts", compositionId: ed.compositionId, texts });
    } else if (ed.type === "addComposition") {
      out.push({ type: "deleteComposition", compositionName: ed.name });
    } else if (ed.type === "setSequenceBreaks") {
      // Addressed by stored word (bare + times) and composition id: stable, no tau geometry.
      const breaks = invertSetSequenceBreaks(preProject, ed);
      if (breaks.length) out.push({ type: "setSequenceBreaks", sequenceMediaRefId: ed.sequenceMediaRefId, breaks });
    } else if (ed.type === "setSequenceWords") {
      // Every change held from → to, addressed by stored word and clip id: swapped
      out.push(invertSetSequenceWords(ed));
    } else if (ed.type === "swapParts") {
      out.push({ type: "swapParts", parts: swapped(ed.parts) });
    }
  }
  out.push(...(invertContiguousMerge(preProject, edits) ?? invertUnmerge(preProject, edits) ?? invertGaps(preProject, edits) ?? []));
  return out;
}

/**
 * The inverse of gaps put into a composition (`insertTaus` of clips that play no recording), and of
 * gaps taken out, each the other, and of gaps made longer or shorter. A gap has no source, so the lanes, which are spans of a source,
 * cannot hold one. Each edit names clips by id and no time, so an edit made since elsewhere does not
 * stand in the way, and nothing but the gap's own clip is written: what is anchored to the clips
 * around it is not touched, and stands where it stood. Null for a batch that does anything else.
 */
function invertGaps(preProject: ResolvedProject, edits: Edit[]): Edit[] | null {
  const ids = new DocIds(preProject.doc);
  /** each composition's clips, as the batch has left them so far */
  const lists = new Map<string, string[]>();
  const out: Edit[] = [];
  for (const e of edits) {
    if (e.type === "insertTaus" && e.newTaus.length > 0 && e.newTaus.every((n) => !n.mediaRefId)) {
      const place = e.beforeTauId === undefined ? "insert" : "before";
      // the ids the insert gives them (lib/store/handlers/clips.ts)
      out.unshift(...e.newTaus.map((n, i): Edit => ({ type: "replaceTau", tauId: n.clip && !ids.has(n.clip.id) ? n.clip.id : ids.mint(`${e.beforeTauId ?? e.afterTauId}|${place}${i}`), newTaus: [] })));
      continue;
    }
    const was = e.type === "replaceTau" ? clipAt(preProject, e.tauId) : undefined;
    if (e.type !== "replaceTau" || !was || "reason" in was || was.addr.on !== "comp" || !was.tau.audioSegment || was.tau.audioSegment.mediaRefId) return null;
    // the same gap, of another length
    if (e.newTaus.length === 1 && !e.newTaus[0].mediaRefId) { out.unshift({ type: "replaceTau", tauId: e.tauId, newTaus: [tauToSpec(was.tau)] }); continue; }
    if (e.newTaus.length > 0) return null;
    const list = lists.get(was.addr.id) ?? was.taus.map((t) => t.id);
    lists.set(was.addr.id, list);
    const i = list.indexOf(was.tau.id);
    const [before, after] = [list[i - 1], list[i + 1]];
    if (before === undefined && after === undefined) return null; // the only clip there was
    list.splice(i, 1);
    out.unshift({ type: "insertTaus", newTaus: [tauToSpec(was.tau)], ...(after !== undefined ? { beforeTauId: after } : { afterTauId: before }) });
  }
  return out.length > 0 ? out : null;
}

/** The inverse of a merge's undo, which gives a clip back as the clips it was: their merge again. */
function invertUnmerge(preProject: ResolvedProject, edits: Edit[]): Edit[] | null {
  const out: Edit[] = [];
  for (const e of edits) {
    if (e.type === "setMarkerAnchors") continue; // the merge moves them itself
    const was = e.type === "replaceTau" ? clipAt(preProject, e.tauId) : undefined;
    if (e.type !== "replaceTau" || !was || "reason" in was || e.newTaus.length < 2) return null;
    const run = e.newTaus.flatMap((n) => (n.clip && n.text !== undefined ? [n.clip] : []));
    if (run.length < e.newTaus.length || !playsRun(tauToSpec(was.tau), run)) return null;
    out.push(...run.slice(1).map((c): Edit => ({ type: "replaceTau", tauId: c.id, newTaus: [] })), { type: "replaceTau", tauId: run[0].id, newTaus: [tauToSpec(was.tau)] });
  }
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
    const clip = clipAt(preProject, head.tauId);
    if ("reason" in clip) return null;
    const { taus: timeline, index: at } = clip;
    // walk forward while the successors are taus THIS batch drops — that is the run
    const run: Tau[] = [timeline[at]];
    for (let k = at + 1; k < timeline.length && drops.has(timeline[k].id); k++) {
      run.push(timeline[k]);
      consumed.add(timeline[k].id);
    }
    // no clip taken in, or taken away and not taken in (a delete that trims one clip and drops the next)
    if (run.length < 2 || !playsRun(head.newTaus[0], run)) return null;
    out.push({ type: "replaceTau", tauId: head.tauId, newTaus: run.map(tauToSpec) });
    // what stands on the first clip stands where it did, also after its last word
    const comp = clip.addr.on === "comp" ? preProject.doc.compositions.find((c) => c.timeline.superTau.taus.some((t) => t.id === head.tauId)) : undefined;
    const anchors = comp ? anchoredComponents(comp.timeline).flatMap(({ id, tauAnchor: { tauId, location } }) => (tauId === head.tauId ? [{ markerId: id, tauId, location }] : [])) : [];
    if (comp && anchors.length > 0) out.push({ type: "setMarkerAnchors", compositionId: comp.id, anchors });
  }
  // every dropped tau must belong to exactly one run, else this batch is something else
  if (consumed.size !== drops.size) return null;
  return out;
}

/** Does this one piece play all the run played, from its first clip's start to its last one's end? */
function playsRun(piece: TauSpec, run: readonly Pick<Tau, "audioSegment">[]): boolean {
  if (!isRecordingSpec(piece) || !run.every((t) => t.audioSegment?.mediaRefId === piece.mediaRefId)) return false;
  const [first, last] = [run[0].audioSegment, run[run.length - 1].audioSegment];
  const slack = run.length * MIN_BAND; // what each seam may carry
  return !!first && !!last && Math.abs(first.offset - piece.offset) < slack && Math.abs(last.offset + last.duration - piece.offset - piece.duration) < slack;
}

/** A clip as the spec that puts it back, whole. */
const tauToSpec = (tau: Tau): TauSpec => ({ mediaRefId: tau.audioSegment?.mediaRefId, offset: tau.audioSegment?.offset, duration: tau.audioSegment?.duration, text: tau.text.string, clip: recordClip(tau) });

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

/** How far inside a span the piece that plays its end is looked for: the end itself is at a cut edge, where
 *  nothing may play, or the next clip, which a spread can have moved away. */
const INSETS = [2e-3, 1e-2, 0];

/** Where the end of a span is on the track's clock, by the piece that plays at it or just inside it
 *  (`inward`: which way that is, 1 or -1), its line carried back to the end itself. */
export function endOnTrack(segs: readonly TrackSeg[], t: SeqT, inward: number): TrackT | null {
  const seg = INSETS.map((by) => segAt(segs, plus(t, inward * by))).find((s) => s !== undefined);
  return seg ? srcOf(seg, t) : null;
}
/** The way back. */
export function endInSequence(segs: TrackSeg[], t: TrackT, inward: number): SeqT | null {
  const seg = INSETS.map((by) => segs.find((s) => playsInstant(s, plus(t, inward * by)))).find((s) => s !== undefined);
  return seg ? outOf(seg, t) : null;
}

/** The track-source projection of comp-cut bands: the track that PLAYS the first band's
 *  midpoint, and every band mapped onto its raw-source clock. Null unless one track maps
 *  all of them (a band spanning a speaker turn, or unmappable edge — falls back to the
 *  sequence-coordinate locator). */
function sourceAnchor(clocks: OneTimeline<SeqT>, bands: Band[]): Anchored["src"] {
  if (bands.length === 0) return undefined;
  // `bands` are comp-cut bands: spans on the cut clips' ref clock, the sequence.
  const mid0 = refAsSeq(between(bands[0][0], bands[0][1]));
  for (const [track, segs] of clocks) {
    if (seqToTrack(segs, mid0) == null) continue;
    const out: TrackBand[] = [];
    let ok = true;
    for (const [a, b] of bands) {
      const sa = endOnTrack(segs, refAsSeq(a), 1);
      const sb = endOnTrack(segs, refAsSeq(b), -1);
      if (sa == null || sb == null || sb - sa < MIN_BAND) {
        ok = false;
        break;
      }
      out.push([sa, sb]);
    }
    if (ok) return { track, bands: out };
  }
  return undefined;
}

/**
 * Attach a track-SOURCE anchor to every comp-level cut/mute/unmute lane, in place. Call with a
 * project that still PLAYS the affected material in its combined sequence — true right after a
 * comp-level cut or strike (both are comp-level; the sequence and the tracks are untouched),
 * which is exactly the `preProject` the lanes were computed against. Only these lanes on the
 * combined-sequence ref need it: track/silence lanes already live on their track's source
 * clock, and per-track comp refs (the duplicate-audio exception) are source-clocked too.
 * See `Anchored`.
 */
export function attachSourceAnchors(project: ResolvedProject, lanes: AppliedLane[]): void {
  // Each lane on its own sequence's tracks: a composition can cut two, and the narration's recording at an
  // interview lane's seconds is unrelated audio.
  const sequences = sequencesOf(project);
  for (const lane of lanes) {
    const on = sequences.asSequence(lane.refId);
    if (lane.track !== undefined || lane.kind === "silence" || !on) continue;
    const clocks = sequences.clocks(on), src = sourceAnchor(clocks, lane.bands), host = lane.kind === "unmute" ? undefined : lane.host;
    const at = (segs: readonly TrackSeg[], [a, b]: Band) => endsOn(segs, [refAsSeq(a), refAsSeq(b)]);
    if (src) lane.src = src;
    lane.ends = [...clocks].map(([track, segs]) => ({ track, bands: lane.bands.map((b) => at(segs, b)), ...(host ? { host: at(segs, [host.offset, plus(host.offset, host.duration)]) } : {}) }));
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
 *     sequence-time spans, and through the audio recorded at its ends (`ends`; before those,
 *     its one track anchor `src`) its track spans.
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
  // (a track-clock rule's own span is one on its speaker's track: its row has no `raw`)
  const onTrack = (track: string) => f.raw?.[track] ?? (ruleClock === "track" && f.speaker === track ? [f.s0, f.s1] as [number, number] : undefined);
  const anchor = lane.src && lane.src.bands.length === lane.bands.length ? onTrack(lane.src.track) : undefined;
  if (anchor && lane.src) {
    const picked = new Set(attributeBands(lane.src.bands, [own(anchor)]));
    lane.src.bands.forEach((b, k) => picked.has(b) && hit.add(lane.bands[k]));
  }
  // which audio of each track was at the ends of band k
  let beside = false;
  for (const { track, bands } of lane.ends ?? []) {
    const span = onTrack(track);
    if (!span) continue;
    beside = true;
    const on = bands.map(([from, to]): Band | null => { const a = from.after ?? from.before, b = to.before ?? to.after; return a && b ? [a[0], later(a[0], b[0])] : null; });
    const picked = new Set(attributeBands(on.filter((b) => b !== null), [own(span)]));
    on.forEach((b, k) => b && picked.has(b) && hit.add(lane.bands[k]));
  }
  if (seqSpans.length === 0 && !anchor && !beside) return null;
  return lane.bands.filter((b) => hit.has(b));
}

/** One lane narrowed to a finding's bands (its track anchor and its text, one per band, with it). */
function narrowLane(lane: AppliedLane, f: FindingSpans): AppliedLane | null {
  let bands = bandsOnLaneClock(lane, f);
  if (bands == null) {
    // nothing on this lane's clock: the pre-`raw` comparison, every span against every band
    const any: Band[] = [[asRef(f.s0), asRef(f.s1)]];
    if (f.seq) any.push([asRef(f.seq[0]), asRef(f.seq[1])]);
    for (const r of Object.values(f.raw ?? {})) any.push([asRef(r[0]), asRef(r[1])]);
    bands = attributeBands(lane.bands, any);
  }
  return withBands(lane, bands);
}

/** The lane with only these of its bands, and what it keeps for each of them; null for none. */
export function withBands(lane: AppliedLane, bands: readonly Band[]): AppliedLane | null {
  if (bands.length === 0) return null;
  if (bands.length === lane.bands.length) return lane;
  const keep = new Set<Band>(bands);
  /** the entries of a list that has one per band */
  const kept = <T>(list: T[]): T[] => (list.length === lane.bands.length ? list.filter((_x, k) => keep.has(lane.bands[k])) : list);
  if (lane.text) return { ...lane, bands: kept(lane.bands), text: kept(lane.text) };
  if (lane.track !== undefined) return { ...lane, bands: kept(lane.bands) };
  const { src, ends } = lane;
  const own = { ...lane, bands: kept(lane.bands) };
  if (src) own.src = { track: src.track, bands: kept(src.bands) };
  if (ends) own.ends = ends.map((e) => ({ ...e, bands: kept(e.bands) }));
  return own;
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

/** What is left of a write's lanes when `taken`, narrowed copies of them, are out. */
export function lanesLeft(lanes: readonly AppliedLane[], taken: readonly (readonly AppliedLane[] | null)[]): AppliedLane[] {
  const held = new Set<Band>(taken.flatMap((t) => t ?? []).flatMap((l) => l.bands));
  return lanes.flatMap((l) => withBands(l, l.bands.filter((b) => !held.has(b))) ?? []);
}
