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
 * Both undo paths use this (`joinsOf`): the command line (lib/fst/undo-rows.ts) and the
 * editor's ⌘Z / ⌘⇧Z / ↩ (lib/fst/editor-revert.ts).
 */

import { plus } from "../clock-types.js";
import type { RefT } from "../clock-types.js";
import { anchoredTauIds, buildMergeContiguousEdits, contiguousRuns } from "../merge-contiguous-edits.js";
import { wordsInSpan } from "../word-slice.js";
import type { AlignmentWord, Effect, FormattedWord, ResolvedProject, Tau, AudioSegment, AudioTau } from "../types.js";
import { audioTauAt, isAudioTau, isTimedTau } from "../types.js";
import { begin } from "../store/txn.js";
import { isRecordingSpec, type Edit, type TauSpec } from "../store/types.js";
import { recordClip, type AppliedLane, type Band, type CompCutLane, type CompRestoreLane, type RecordedClip, type TrackSilenceLane } from "./action-log.js";
import { laneComp, laneTrack } from "./lane-home.js";
import { anchoredComponents } from "../store/anchors.js";
import { compClipWords } from "../comp-words.js";
import { wordKeys } from "../word-key.js";
import { effectsOfPiece, hasEffectsOf, withIdsOf } from "../clip-effects.js";
import { isSpacer, spacerSpec } from "../spacer.js";
import { renderedDuration, SAME } from "../coordinate-clock.js";
import { endingOf, joinTexts } from "../text-of-clip.js";
import { joinChanges, playsDifferently } from "../clip-piece.js";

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
  /** Words the silence cut through (`AppliedLane.split`). */
  split?: TrackSilenceLane["split"];
  /** What stood beside the silence (`AppliedLane.parted`). */
  parted?: TrackSilenceLane["parted"];
}

export interface RejoinOptions {
  /** More clips this ref is known to have been, from other rows of the log. Only used to
   *  pick how far a join reaches and to give a join that recreates one of them its exact
   *  duration (and, from its record, its fields) back; they never join anything on their own. */
  hosts?: { refId: string; host: HostClip; clip?: RecordedClip; split?: TrackSilenceLane["split"] }[];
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

/** Is a clip the recorded one, to the order of its keys? */
const isClip = (t: Tau, was: RecordedClip): boolean => JSON.stringify(recordClip(t)) === JSON.stringify(was);

/** Is a joined clip the one another row recorded, but for the fields a join cannot tell (their
 *  order, flags no pair of pieces has to agree on)? Unlike the undone row's own record, such a
 *  record may be older than an edit to the clip. */
function isRecorded(rec: AudioTau<RecordedClip>, joined: TauSpec, head: AudioTau, effects: Effect[]): boolean {
  const a = rec.audioSegment;
  const alike = (x: unknown, y: unknown) => JSON.stringify(x ?? {}) === JSON.stringify(y ?? {});
  return (
    joinChanges(rec, head) === null &&
    alike(a.audioFades, joined.audioFades) && alike(a.videoFades, joined.videoFades) &&
    (a.effects ?? []).length === effects.length
  );
}

/**
 * The edits that join, on each track, the flush pieces holding a restored band.
 *
 * How far a join reaches: the smallest recorded clip (`host`) around the restored bands whose
 * edges no piece of the run straddles, one of the rows being undone before any other row's; the
 * pieces inside it are joined, the rest of the run is left as it was (a flush split the silence
 * did not make is not the undo's to remove). With no recorded clip that fits (rows recorded
 * before `host`), the whole flush run, as before.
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
    if (mine.every((r) => r.bands.length === 0)) continue;
    const taus = track.scene.timeline.superTau.taus;
    const anchored = anchoredTauIds(track.scene.timeline);
    /** a recorded clip of this track's recording */
    const onRef = <T extends { audioSegment?: AudioSegment }>(t: T | undefined): t is AudioTau<T> => !!t && t.audioSegment?.mediaRefId === ref;
    const hosts: HostClip[] = [
      ...mine.flatMap((r) => (r.host ? [r.host] : [])),
      ...(opts.hosts ?? []).filter((h) => h.refId === ref).map((h) => h.host),
    ];
    const own = new Set(mine.map((r) => r.host));
    const records = [...mine, ...(opts.hosts ?? []).filter((h) => h.refId === ref)].map((r) => r.clip).filter(onRef);
    const plain = taus.map((t) =>
      onRef(t) && t.audioSegment.effects?.length && records.some((c) => fromClip(c.audioSegment, [t]))
        ? { ...t, audioSegment: { ...t.audioSegment, effects: [] } }
        : t,
    );
    const joined = new Set<string>();
    // silenced whole: the clip that came back in the silence's place is that one
    for (const { host, clip } of mine) {
      const at = taus.find((t) => onRef(t) && t.audioSegment.offset === host?.offset && t.audioSegment.duration === host?.duration);
      if (at && host && clip && !taus.some((t) => t.id === clip.id && t !== at) && !isClip(at, clip)) edits.push({ type: "replaceTau", tauId: at.id, newTaus: [{ mediaRefId: ref, ...host, text: at.text.string, clip }] });
    }
    for (const run of contiguousRuns(plain, anchored).runs) {
      const pieces = run.tauIds.map((_, k) => audioTauAt(taus, run.headIndex + k));
      for (const bands of byClip(mine)) {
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
        .sort((x, y) => Number(own.has(y)) - Number(own.has(x)) || x.duration - y.duration);
      for (const h of windows) {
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
      if (chosen.length < 2 || chosen.some((p) => joined.has(p.id))) continue;
      if (chosen.some((p) => opts.pinned?.has(p.id))) continue;
      // the one recorded clip whose effects all the pieces have
      const [first, last] = [spanOf(chosen[0]), spanOf(chosen[chosen.length - 1])];
      const carrying = chosen.find((p) => p.audioSegment.effects?.length);
      const source = carrying && records.find((c) => {
        const a = c.audioSegment;
        return a.effects?.length && a.offset <= first[0] + EDGE && a.offset + a.duration >= last[1] - EDGE && fromClip(a, chosen);
      });
      if (carrying && !source) continue;
      const split = [...mine, ...(opts.hosts ?? []).filter((h) => h.refId === ref)].flatMap((r) => r.split ?? []);
      const text = joinedText(chosen, project.mediaRefById.get(ref)?.voiceover?.metadata?.alignment ?? [], split, mine.flatMap((r) => r.parted ?? []));
      for (const p of chosen) joined.add(p.id);
      const bare = chosen.map((p) => plain[taus.indexOf(p)]);
      // the pieces that go, then the clip: it takes the id it had, which one of them can have
      for (const e of buildMergeContiguousEdits(bare, anchored).reverse()) {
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
  }
  return edits;
}

/** The restored bands, those cut out of one clip together: two clips can lie flush in the recording, and
 *  are not one for that. Of clips that overlap (one was a piece of the other), and of rows that did
 *  not record theirs, nothing says they are two. */
function byClip(restored: readonly RestoredBands[]): Band[][] {
  const groups: { from: number; to: number; bands: Band[] }[] = [];
  for (const { host, bands } of restored) {
    let g = { from: host ? host.offset : -Infinity, to: host ? host.offset + host.duration : Infinity, bands: [...bands] };
    for (const o of groups.filter((x) => x.from < g.to - EDGE && x.to > g.from + EDGE)) {
      groups.splice(groups.indexOf(o), 1);
      g = { from: Math.min(g.from, o.from), to: Math.max(g.to, o.to), bands: [...o.bands, ...g.bands] };
    }
    groups.push(g);
  }
  return groups.map((g) => g.bands);
}

/**
 * The text of track pieces joined back into one clip (`joinTexts`), plus any word of the recording that NO piece holds but the joined clip does. A clip holds
 * a word when at least half of it lies inside (wordsInSpan), so a silence narrower
 * than half a word, inside it, leaves that word in none of the three pieces: the audio before
 * and after each hold too little of it, and so does the restored band. The silence dropped it
 * from the transcript, the undo plays it again, and the joined clip, which holds it whole,
 * must say it: without it the clip's text is a word short of its alignment (tau-text-drift).
 * It goes back where it falls among the pieces, as the row has it (`split`), else bare. A word
 * cut in its very middle is in both pieces that meet there (wordsInSpan), and is said once. A break the undo being
 * redone made there is what it was (`parted`), if nobody changed it since.
 */
function joinedText(pieces: AudioTau[], alignment: AlignmentWord[], split: NonNullable<TrackSilenceLane["split"]>, parted: NonNullable<TrackSilenceLane["parted"]>): string {
  const spans = pieces.map(spanOf);
  const key = (w: AlignmentWord) => `${w.startTime}:${w.endTime}`;
  const words = spans.map(([a, b]) => wordsInSpan(alignment, a, b).map(key));
  const held = new Set(words.flat());
  const lost = wordsInSpan(alignment, spans[0][0], spans[spans.length - 1][1]).filter((w) => !held.has(key(w)));
  const asRecorded = (w: AlignmentWord) => split.find((s) => Math.abs(s.at - w.startTime) < EDGE && wordKeys(s.text).join() === wordKeys(w.word).join())?.text ?? `${w.word} `;
  const texts: string[] = [];
  let k = 0;
  pieces.forEach((p, i) => {
    const again = i > 0 && words[i].length > 0 && words[i][0] === words[i - 1].at(-1);
    const text = again ? p.text.string.replace(/^\s*\S+\s*/, "") : p.text.string, ends = endingOf(text);
    const was = parted.find((x) => Math.abs(x.at - spans[i][1]) < SAME && x.left === ends)?.was;
    texts.push(was === undefined ? text : text.slice(0, text.length - ends.length) + was);
    const next = i + 1 < pieces.length ? spans[i + 1][0] : Infinity;
    for (; k < lost.length && (lost[k].startTime + lost[k].endTime) / 2 < next; k++) texts.push(asRecorded(lost[k]));
  });
  return joinTexts(texts);
}

// ─── composition clips ───────────────────────────────────────────────────────


const isTrackSilence = (l: AppliedLane): l is TrackSilenceLane => l.kind === "silence" && l.track !== undefined;
/** A composition's clip cut, muted in part or grown: its span is the one its undo gives back. */
const changesCompClip = (l: AppliedLane): l is CompCutLane | CompRestoreLane => (l.kind === "cut" || l.kind === "mute" || l.kind === "restore") && l.track === undefined;

/** Did it change a clip that an undo makes the one it was again? */
export const changesAClip = (l: AppliedLane): boolean => isTrackSilence(l) || changesCompClip(l) || l.silences !== undefined;

/** Every track clip the lanes record a silence being cut out of, by ref. */
export const recordedHosts = (lanes: readonly AppliedLane[]): NonNullable<RejoinOptions["hosts"]> =>
  lanes.filter(isTrackSilence).flatMap(({ refId, host, clip, split }) => (host ? [{ refId, host, clip, split }] : []));

/** The joins an undo of these lanes ends with, on the project the undo has left. */
export function joinsOf(project: ResolvedProject, undone: readonly AppliedLane[], opts: RejoinOptions): Edit[] {
  const joins = [
    ...rejoinEdits(project, undone.filter(isTrackSilence), opts),
    ...rejoinCompEdits(project, undone.filter(changesCompClip), opts),
  ];
  if (!undone.some((l) => l.silences)) return joins;
  return [...joins, ...silencesPutBack(joins.length > 0 ? begin(project).run(joins).sketch : project, undone, opts.pinned)];
}

/** The edits that make the silences of a track the ones these lanes recorded (`SilentRun`), and the clips
 *  beside them the ones that were there, wherever a run lies between the same two places of the recording again
 *  and is as long. `undone` is newest first: of two that recorded a run, the older one's stands. */
function silencesPutBack(project: ResolvedProject, undone: readonly AppliedLane[], pinned: ReadonlySet<string> = new Set()): Edit[] {
  const runs = new Map<string, { now: Tau[]; specs: TauSpec[] }>(), beside = new Map<string, { needs: string[]; edit: Edit }>();
  const near = (a: number | undefined, b: number | undefined) => a === b || (a !== undefined && b !== undefined && Math.abs(a - b) < SAME);
  const long = (all: readonly { audioSegment?: AudioSegment }[]) => all.reduce((sum, t) => sum + renderedDuration(t.audioSegment), 0);
  for (const lane of undone) {
    const taus = (lane.silences && laneTrack(project, lane)?.scene.timeline.superTau.taus) ?? [];
    for (const was of lane.silences ?? []) {
      for (let l = 0, r = 0; l < taus.length; l = r + 1) {
        for (r = l; isSpacer(taus[r]?.audioSegment); r++);
        const now = taus.slice(l, r), sides = [taus[l - 1], taus[r]], [a, b] = sides.map((t) => t?.audioSegment);
        if (now.length === 0 || sides.some((t) => t && t.audioSegment?.mediaRefId !== lane.refId)) continue;
        if (!near(a && a.offset + a.duration, was.from) || !near(b?.offset, was.to) || !near(long(now), long(was.silences))) continue;
        sides.forEach((t, i) => {
          const clip = i === 0 ? was.before : was.after;
          if (!t || !isAudioTau(t) || !clip || pinned.has(t.id)) return;
          const { mediaRefId, offset } = t.audioSegment, whole = near(t.audioSegment.duration, clip.duration), said = t.text.string;
          const id = taus.some((o) => o.id === clip.id && !now.includes(o)) ? t.id : clip.id;
          const duration = whole ? clip.duration : t.audioSegment.duration, text = whole ? said.slice(0, said.length - endingOf(said).length) + clip.ends : said;
          if (id === t.id && duration === t.audioSegment.duration && text === said) return;
          beside.set(t.id, { needs: [id], edit: { type: "replaceTau", tauId: t.id, newTaus: [{ mediaRefId, offset, duration, text, clip: { ...recordClip(t), id } }] } });
        });
        const same = now.length === was.silences.length && now.every((t, i) => t.id === was.silences[i].id && t.audioSegment?.duration === was.silences[i].audioSegment?.duration);
        if (same) runs.delete(now[0].id);
        else runs.set(now[0].id, { now, specs: was.silences.flatMap((clip) => (clip.audioSegment ? [{ ...spacerSpec(renderedDuration(clip.audioSegment)), clip }] : [])) });
      }
    }
  }
  // An id goes to its owner once whoever has it now has given it up.
  const drops: Edit[] = [], owed = new Set([...beside.values()].flatMap((x) => x.needs));
  const todo = new Map([...beside]);
  for (const { now, specs } of runs.values()) {
    const stays = now.find((t) => !owed.has(t.id)) ?? now[0];
    for (const t of now) if (t !== stays) drops.push({ type: "replaceTau", tauId: t.id, newTaus: [] });
    todo.set(stays.id, { needs: specs.flatMap((n) => (n.clip ? [n.clip.id] : [])), edit: { type: "replaceTau", tauId: stays.id, newTaus: specs } });
  }
  const puts: Edit[] = [];
  while (todo.size > 0) {
    const [id, { edit }] = [...todo].find(([own, x]) => x.needs.every((n) => n === own || !todo.has(n))) ?? [...todo][0];
    puts.push(edit);
    todo.delete(id);
  }
  return [...drops, ...puts];
}

/**
 * The edits that give each composition clip a cut being undone had split its pieces back as
 * the one clip it was: id, span and duration to the last
 * bit, and every field the row recorded (gain, speed, mute flag, effects, speaker). The text
 * is the pieces' texts joined (`joinTexts`), or the one the clip had (`asSaid`). What the cut moved off the clip's words (a heading, a
 * card) goes back to its place, unless it was moved elsewhere since.
 *
 * Undoing a cut puts the removed material back as a clip of its own between the pieces the
 * cut left, so one clip comes back as flush pieces (a filler cut twice: five). Only a row
 * that recorded the clip (`host` and `clip`) is joined, and only when the pieces still tile
 * exactly that span, in order, with nothing else between them; otherwise the pieces are left
 * as they are (rows recorded before `clip`, a composition edited since, a piece whose flag,
 * gain, speed or effects a later edit changed). A run holding a clip another live row names
 * by id (`pinned`) is left split too. A single piece that is the
 * recorded span is given its recorded fields and duration back. Composition clips are not
 * what the sequence's text is built from: no rebuild is owed.
 */
function rejoinCompEdits(project: ResolvedProject, restored: (CompCutLane | CompRestoreLane)[], opts: Pick<RejoinOptions, "pinned"> = {}): Edit[] {
  const edits: Edit[] = [];
  const claimed = new Set<string>();
  const cameBack = new Set(restored.flatMap((r) => (r.kind !== "restore" && r.before !== undefined && r.clip ? [r.clip.id] : [])));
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
      !isTimedTau(c) ||
      !fromClip(c.audioSegment, pieces) ||
      pieces.some((p) => playsDifferently(p, c) !== null)
    )
      continue;
    const head = pieces[0];
    const text = asSaid(project, r, joinTexts(pieces.map((p) => p.text.string)));
    // after the join, on the clip's id; a cut leaves them on a piece or on a clip or two away (the next
    // one's first word can be cut too). One further off was moved there since.
    const stayed = (t: Tau): boolean => !cameBack.has(t.id);
    const near = new Set([...taus.slice(0, start).filter(stayed).slice(-2), ...pieces, ...taus.slice(start + pieces.length).filter(stayed).slice(0, 2)].map((t) => t.id));
    if (r.kind !== "restore") for (const id of [r.before, ...(r.ahead ?? [])]) if (id) near.add(id); // where the cut itself put them
    const anchors = (r.anchors ?? []).flatMap(({ id, location, tie }) => {
      const now = anchoredComponents(rc.composition.timeline).find((x) => x.id === id)?.tauAnchor;
      return now && near.has(now.tauId) ? [{ markerId: id, tauId: taus.some((t) => t.id === c.id && !pieces.some((p) => p.id === t.id)) ? head.id : c.id, location, ...(tie !== undefined ? { tie } : {}) }] : [];
    });
    const back: Edit[] = anchors.length > 0 ? [{ type: "setMarkerAnchors", compositionId: rc.composition.id, anchors }] : [];
    if (pieces.length === 1 && head.audioSegment.duration === r.host.duration && text === head.text.string && head.id === c.id && isClip(head, c)) {
      edits.push(...back);
      continue;
    }
    for (const p of pieces) claimed.add(p.id);
    for (const p of pieces.slice(1)) edits.push({ type: "replaceTau", tauId: p.id, newTaus: [] });
    edits.push({
      type: "replaceTau",
      tauId: head.id,
      newTaus: [{ mediaRefId: r.refId, offset: w0, duration: r.host.duration, text, clip: c }],
    });
    edits.push(...back);
  }
  return edits;
}

const sameWord = (a: string, b: string): boolean => a === b || wordKeys(a).join() === wordKeys(b).join();

/** The joined text, or the one the clip had (`said`) when they differ only in the words that came
 *  back and the breaks beside them: a change to any other word since is not the undo's to take back. */
function asSaid(project: ResolvedProject, { kind, said, host, clip, refId, bands }: CompCutLane | CompRestoreLane, joined: string): string {
  const ref = project.sequenceWordsById.get(refId);
  if (said === undefined || said === joined || !host || !clip || !ref) return joined;
  const was = compClipWords({ ...clip, isBlocked: false, text: { string: said, attributes: [] } } as Tau, ref) ?? [];
  const back = (w: FormattedWord | undefined): boolean => !!w && bands.some(([a, b]) => w.startTime < b && w.endTime > a);
  let rest = joined.trimStart();
  for (const [i, w] of was.entries()) {
    const [, word, after] = /^(\S*)(\s*)/.exec(rest) ?? ["", "", ""];
    // one that both sides of the cut held too little of is in no piece
    const beside = back(was[i + 1]) || (kind === "restore" && i === was.length - 1); // a clip that grew went on past its last word
    if (word === w.formatted ? after !== w.trailing && !back(w) && !beside : !back(w)) return joined;
    if (sameWord(word, w.formatted)) rest = rest.slice(word.length + after.length);
  }
  return was.length > 0 && rest === "" ? said : joined;
}
