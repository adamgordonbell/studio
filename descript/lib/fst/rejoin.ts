/**
 * fst/rejoin.ts — join a clip back together after its silence (track) or cut (composition) is
 * undone.
 *
 * Silencing a word on a track splits its clip in three (audio, gain:0 spacer, audio). Undoing
 * it puts the audio back in place of the spacer, which leaves three clips flush in the
 * recording where there was one. Left that way the track gains clips with every fix-and-undo,
 * the project is not what it was before the fix, and the app's roll-up, which lays out energy
 * clip by clip (`Math.trunc(duration * 10)` samples each), would merge the sequence text
 * differently. So the pieces are joined again, by the lossless rule `merge-contiguous` uses,
 * and the joined clip gets back the duration it had to the last bit (`AppliedLane.host`), not
 * `end - offset`.
 *
 * Both undo paths use this: the command line (`rejoinRestoredEdits`, cli/revert.ts) and the
 * editor's ⌘Z / ⌘⇧Z / ↩ (`computeEditorRevert`, lib/fst/editor-revert.ts).
 */

import { plus } from "../clock-types.js";
import type { RefT } from "../clock-types.js";
import { anchoredTauIds, buildMergeContiguousEdits, contiguousRuns } from "../lint/rules/tau-contiguous-split.js";
import { wordsInSpan } from "../word-slice.js";
import type { AlignmentWord, Effect, ResolvedProject, Tau, AudioSegment, AudioTau } from "../types.js";
import { audioTauAt, isAudioTau } from "../types.js";
import { isRecordingSpec, type Edit, type TauSpec } from "../store/types.js";
import { recordClip, type AppliedLane, type Band, type RecordedClip } from "./action-log.js";
import { laneComp } from "./lane-home.js";
import { effectsOfPiece, hasEffectsOf, withIdsOf } from "../clip-effects.js";

/** A clip as it stood before a silence split it: `AppliedLane.host`. */
export interface HostClip {
  offset: RefT;
  duration: number;
}

/** What an undo restored on one track ref: the bands that are audible again, and the clip
 *  they were silenced out of, when the row recorded it. */
export interface RestoredBands {
  refId: string;
  bands: Band[];
  host?: HostClip;
  /** The clip itself as it was (`AppliedLane.clip`): a join that recreates `host` gets back its
   *  id, every field and their order. */
  clip?: RecordedClip;
}

export interface RejoinOptions {
  /** More clips this ref is known to have been, from other rows of the log. Only used to
   *  pick how far a join reaches and to give a join that recreates one of them its exact
   *  duration (and, from its record, its fields) back; they never join anything on their own. */
  hosts?: { refId: string; host: HostClip; clip?: RecordedClip }[];
  /** Tau ids another live row of the log addresses by id. A join removes every piece but the
   *  first, so a run holding one of these is left split: the undo is still right, the row
   *  that names the piece stays revertible. */
  pinned?: Set<string>;
}

/** Band overlap tolerance (s), as in revert.ts. */
const EPS = 5e-3;
/** Tolerance for "this piece lies inside that clip": float residue of offset + duration. */
const EDGE = 1e-6;

const spanOf = ({ audioSegment: a }: AudioTau): [RefT, RefT] => [a.offset, plus(a.offset, a.duration)];

/** Do pieces carry what a cut leaves of the recorded clip's effects? None at all will do: cuts
 *  made before pieces kept them left none. */
const fromClip = (was: AudioSegment, pieces: AudioTau[]): boolean =>
  pieces.every(({ audioSegment: a }) =>
    !a.effects?.length || (a.offset >= was.offset - EDGE && a.offset + a.duration <= was.offset + was.duration + EDGE && hasEffectsOf(was, a)));

/** Is a joined clip the one another row recorded, but for the fields a join cannot tell (their
 *  order, flags no pair of pieces has to agree on)? Unlike the undone row's own record, such a
 *  record may be older than an edit to the clip. */
function isRecorded(rec: AudioTau<RecordedClip>, joined: TauSpec, head: AudioTau, effects: Effect[]): boolean {
  const a = rec.audioSegment;
  const alike = (x: unknown, y: unknown) => JSON.stringify(x ?? {}) === JSON.stringify(y ?? {});
  return (
    (a.gain ?? 1) === (joined.gain ?? 1) && (a.speed ?? 1) === (joined.speed ?? 1) &&
    Boolean(rec.isBlocked) === Boolean(head.isBlocked) && Boolean(rec.ignoreAlignment) === Boolean(head.ignoreAlignment) &&
    a.channels === head.audioSegment.channels && rec.defaultSpeaker?.speakerId === head.defaultSpeaker?.speakerId &&
    alike(a.audioFades, joined.audioFades) && alike(a.videoFades, joined.videoFades) &&
    (a.effects ?? []).length === effects.length
  );
}

/**
 * The edits that join, on each track, the flush pieces holding a restored band.
 *
 * How far a join reaches: the smallest recorded clip (`host`) around the restored bands whose
 * edges no piece of the run straddles; the pieces inside it are joined, the rest of the run is
 * left as it was (a flush split the silence did not make is not the undo's to remove). With
 * no recorded clip that fits (rows recorded before `host`), the whole flush run, as before.
 *
 * Clips carrying effects are joined only when a recorded clip accounts for them: each piece has
 * what a cut leaves of that clip's, and the joined clip gets the recorded ones back, cropped to
 * its span. Effects no record explains were changed since, and their clip is left as it is.
 *
 * Track clips are what the sequence's alignment points at: the caller owes a
 * `rebuildSequenceAlignment` after these edits.
 */
export function rejoinEdits(project: ResolvedProject, restored: RestoredBands[], opts: RejoinOptions = {}): Edit[] {
  const edits: Edit[] = [];
  for (const track of project.tracks) {
    const ref = track.mediaRef.id;
    const mine = restored.filter((r) => r.refId === ref);
    const bands = mine.flatMap((r) => r.bands);
    if (bands.length === 0) continue;
    const taus = track.scene.timeline.superTau.taus;
    const anchored = anchoredTauIds(track.scene.timeline);
    /** a recorded clip of this track's recording */
    const onRef = <T extends { audioSegment?: AudioSegment }>(t: T | undefined): t is AudioTau<T> => !!t && t.audioSegment?.mediaRefId === ref;
    // the row's own clip first: on a tie in width it is the one to trust
    const hosts: HostClip[] = [
      ...mine.flatMap((r) => (r.host ? [r.host] : [])),
      ...(opts.hosts ?? []).filter((h) => h.refId === ref).map((h) => h.host),
    ];
    const records = [...mine, ...(opts.hosts ?? []).filter((h) => h.refId === ref)].map((r) => r.clip).filter(onRef);
    const plain = taus.map((t) =>
      onRef(t) && t.audioSegment.effects?.length && records.some((c) => fromClip(c.audioSegment, [t]))
        ? { ...t, audioSegment: { ...t.audioSegment, effects: [] } }
        : t,
    );
    for (const run of contiguousRuns(plain, anchored).runs) {
      const pieces = run.tauIds.map((_, k) => audioTauAt(taus, run.headIndex + k));
      const hit = bands.filter(([b0, b1]) =>
        pieces.some((p) => {
          const s = spanOf(p);
          return s[0] < b1 - EPS && s[1] > b0 + EPS;
        }),
      );
      if (hit.length === 0) continue;
      const lo = Math.min(...hit.map((b) => b[0]));
      const hi = Math.max(...hit.map((b) => b[1]));
      let chosen = pieces;
      let host: HostClip | undefined;
      const windows = hosts
        .filter((h) => h.offset <= lo + EPS && h.offset + h.duration >= hi - EPS)
        .map((h, i) => ({ h, i }))
        .sort((x, y) => x.h.duration - y.h.duration || x.i - y.i);
      for (const { h } of windows) {
        const w0 = h.offset;
        const w1 = h.offset + h.duration;
        const inside = pieces.filter((p) => {
          const s = spanOf(p);
          return s[0] >= w0 - EDGE && s[1] <= w1 + EDGE;
        });
        const straddles = pieces.some((p) => {
          const s = spanOf(p);
          return s[0] < w1 - EDGE && s[1] > w0 + EDGE && !(s[0] >= w0 - EDGE && s[1] <= w1 + EDGE);
        });
        if (straddles) continue;
        chosen = inside;
        host = h;
        break;
      }
      if (chosen.length < 2) continue;
      if (chosen.some((p) => opts.pinned?.has(p.id))) continue;
      // the one recorded clip whose effects all the pieces have
      const [first, last] = [spanOf(chosen[0]), spanOf(chosen[chosen.length - 1])];
      const carrying = chosen.find((p) => p.audioSegment.effects?.length);
      const source = carrying && records.find((c) => {
        const a = c.audioSegment;
        return a.effects?.length && a.offset <= first[0] + EDGE && a.offset + a.duration >= last[1] - EDGE && fromClip(a, chosen);
      });
      if (carrying && !source) continue;
      const text = joinedText(chosen, project.mediaRefById.get(ref)?.voiceover?.metadata?.alignment ?? []);
      const bare = chosen.map((p) => plain[taus.indexOf(p)]);
      for (const e of buildMergeContiguousEdits(bare, anchored)) {
        if (e.type === "replaceTau" && e.newTaus?.length === 1) {
          const n = e.newTaus[0];
          n.text = text;
          // …and its duration is the one the clip had before it was split, when that is the
          // clip this join recreates: the same start and end get the same bits back.
          const was = [host, ...hosts].find(
            (h) => h && h.offset === n.offset && Math.abs(h.offset + h.duration - ((n.offset ?? 0) + (n.duration ?? 0))) < 1e-9,
          );
          if (was) n.duration = was.duration;
          // …and, when it is the clip the row recorded whole, every field it had
          const rec = was && mine.find((r) => r.host === was && r.clip && r.clip.audioSegment?.mediaRefId === ref)?.clip;
          if (source && isRecordingSpec(n)) n.effects = withIdsOf(effectsOfPiece(source.audioSegment, n.offset, n.duration), (chosen[0].audioSegment.effects?.length ? chosen[0] : carrying).audioSegment.effects);
          if (rec) n.clip = rec;
          else if (was) {
            // the last of several silences in one clip, undone out of order: another row recorded it whole
            const whole = (opts.hosts ?? []).filter((h) => h.refId === ref && h.host.offset === was.offset && h.host.duration === was.duration).map((h) => h.clip).filter(onRef).at(-1);
            if (whole && isRecorded(whole, n, chosen[0], n.effects ?? []) && (!source || fromClip(whole.audioSegment, chosen))) n.clip = whole;
          }
        }
        edits.push(e);
      }
    }
  }
  return edits;
}

/**
 * The text of track pieces joined back into one clip: their texts end to end, except that a
 * piece with no words carries a lone "\n" (every clip must have some text), which was never
 * part of the transcript: left in, each undone silence would add a blank paragraph.
 *
 * …plus any word of the recording that NO piece holds but the joined clip does. A clip holds
 * a word when at least half of it lies inside (wordsInSpan), so a silence narrower
 * than half a word, inside it, leaves that word in none of the three pieces: the audio before
 * and after each hold too little of it, and so does the restored band. The silence dropped it
 * from the transcript, the undo plays it again, and the joined clip, which holds it whole,
 * must say it: without it the clip's text is a word short of its alignment (tau-text-drift).
 * It goes back, bare, where it falls among the pieces.
 */
function joinedText(pieces: AudioTau[], alignment: AlignmentWord[]): string {
  const spans = pieces.map(spanOf);
  const key = (w: AlignmentWord) => `${w.startTime}:${w.endTime}`;
  const held = new Set(spans.flatMap(([a, b]) => wordsInSpan(alignment, a, b).map(key)));
  const lost = wordsInSpan(alignment, spans[0][0], spans[spans.length - 1][1]).filter((w) => !held.has(key(w)));
  let out = "";
  let k = 0;
  pieces.forEach((p, i) => {
    const t = p.text?.string ?? "";
    if (t.trim() !== "") out += t;
    const next = i + 1 < pieces.length ? spans[i + 1][0] : Infinity;
    for (; k < lost.length && (lost[k].startTime + lost[k].endTime) / 2 < next; k++) {
      if (out !== "" && !/\s$/.test(out)) out += " ";
      out += `${lost[k].word} `;
    }
  });
  return out !== "" ? out : "\n";
}

// ─── composition clips ───────────────────────────────────────────────────────

/** What an undo restored in one composition: the bands that play again, and the clip they
 *  were cut out of, when the row recorded it (`AppliedLane.host` and `.clip`). */
export interface RestoredCompBands {
  comp?: string;
  refId: string;
  bands: Band[];
  host?: HostClip;
  clip?: RecordedClip;
}

/** The composition cuts and strikes among a row's lanes, as an undo restores them. */
export function restoredCompBands(lanes: AppliedLane[] | undefined): RestoredCompBands[] {
  return (lanes ?? []).filter((l) => (l.kind === "cut" || l.kind === "mute") && l.comp).map((l) => ({ comp: l.comp, refId: l.refId, bands: l.bands, host: l.host, clip: l.clip }));
}

/**
 * The edits that give each composition clip a cut being undone had split its pieces back as
 * the one clip it was: id (the first piece already has it), span and duration to the last
 * bit, and every field the row recorded (gain, speed, mute flag, effects, speaker). The text
 * is the pieces' texts end to end.
 *
 * Undoing a cut puts the removed material back as a clip of its own between the pieces the
 * cut left, so one clip comes back as flush pieces (a filler cut twice: five). Only a row
 * that recorded the clip (`host` and `clip`) is joined, and only when the pieces still tile
 * exactly that span, in order, with nothing else between them; otherwise the pieces are left
 * as they are (rows recorded before `clip`, a composition edited since, a piece whose flag,
 * gain, speed or effects a later edit changed). A run holding a clip another live row names
 * by id (`pinned`) is left split too. A single piece that is the
 * recorded span is given its recorded fields and duration back. Composition clips are not
 * what the sequence's text is built from: no rebuild is owed. A piece with no words adds
 * nothing to the text (its "\n" is only there because a clip must have text).
 */
export function rejoinCompEdits(project: ResolvedProject, restored: RestoredCompBands[], opts: Pick<RejoinOptions, "pinned"> = {}): Edit[] {
  const edits: Edit[] = [];
  const claimed = new Set<string>();
  for (const r of restored) {
    const c = r.clip;
    if (!r.host || !c) continue;
    const rc = laneComp(project, r);
    if (!rc) continue;
    const taus: Tau[] = rc.composition.timeline.superTau.taus;
    const w0 = r.host.offset;
    const w1 = r.host.offset + r.host.duration;
    // the pieces: the consecutive clips on this ref from the one that starts the span to the
    // one that ends it, each starting where the last ended. The first is the clip's own id
    // when it is still there (the cut's first piece keeps it): a composition that plays the
    // same audio twice has another clip starting at the same point.
    const startsSpan = (t: Tau) => t.audioSegment?.mediaRefId === r.refId && t.audioSegment.offset != null && Math.abs(t.audioSegment.offset - w0) <= EDGE;
    const byId = taus.findIndex((t) => t.id === c.id && startsSpan(t));
    const start = byId >= 0 ? byId : taus.findIndex(startsSpan);
    if (start < 0) continue;
    const pieces: AudioTau[] = [];
    let end = w0;
    for (let i = start; i < taus.length; i++) {
      const t = taus[i];
      if (!isAudioTau(t) || t.audioSegment.mediaRefId !== r.refId || t.audioSegment.offset == null || t.audioSegment.duration == null) break;
      const s = spanOf(t);
      if (Math.abs(s[0] - end) > EDGE || s[1] > w1 + EDGE) break;
      pieces.push(t);
      end = s[1];
      if (Math.abs(end - w1) <= EDGE) break;
    }
    if (Math.abs(end - w1) > EDGE) continue; // the span is not tiled: not the clip it was
    if (pieces.some((p) => claimed.has(p.id))) continue;
    if (pieces.slice(1).some((p) => opts.pinned?.has(p.id))) continue;
    // Each piece must still be what the cut (and the undo) left of the clip: its mute flag,
    // gain and speed (the pieces carry those), and its effects what a cut leaves of the clip's.
    // Anything else was changed by a later edit, which the join must not undo.
    if (
      !c.audioSegment ||
      !fromClip(c.audioSegment, pieces) ||
      pieces.some(
        (p) =>
          Boolean(p.isBlocked) !== Boolean(c.isBlocked) ||
          (p.audioSegment?.gain ?? 1) !== (c.audioSegment?.gain ?? 1) ||
          (p.audioSegment?.speed ?? 1) !== (c.audioSegment?.speed ?? 1),
      )
    )
      continue;
    const head = pieces[0];
    if (pieces.length === 1 && head.audioSegment.duration === r.host.duration && sameFields(recordClip(head), c)) continue;
    for (const p of pieces) claimed.add(p.id);
    // As on a track: a piece with no words carries a lone "\n" (every clip must have some
    // text), which was never part of the clip's text. The cut leaves one where it trims the
    // silence after the last word short of the clip's end, and kept in, the joined clip gained
    // a line break ("I know.\n" came back "I know.\n\n").
    const said = pieces.map((p) => p.text?.string ?? "").filter((t) => t.trim() !== "");
    edits.push({
      type: "replaceTau",
      tauId: head.id,
      newTaus: [{ mediaRefId: r.refId, offset: w0, duration: r.host.duration, text: said.length ? said.join("") : "\n", clip: c }],
    });
    for (const p of pieces.slice(1)) edits.push({ type: "replaceTau", tauId: p.id, newTaus: [] });
  }
  return edits;
}

/** Two recorded clips alike in every field but id (keys in any order). */
function sameFields(a: RecordedClip, b: RecordedClip): boolean {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sort({ ...a, id: "" })) === JSON.stringify(sort({ ...b, id: "" }));
}
