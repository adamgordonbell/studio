/**
 * Rule: track-speaker-change-break (assertion; document only)
 *
 * A paragraph break ("\n" on a word's `trailing`) at a speaker change belongs to the SEQUENCE
 * text: the roll-up writes one after every word whose next combined word is another speaker's
 * (sequenceRollup), whatever the track says. A break inside one speaker's run is a real
 * paragraph break and lives on the track word. Before `seqWordToTrack` (lib/clean-into-descript.ts),
 * putting a cleaned transcript back carried the speaker-change breaks down onto the track words,
 * so projects cleaned then hold them on their tracks. They do nothing while the other speaker's
 * word follows; once a cut removes that word, the break shows up as a paragraph break in the
 * middle of a sentence ("…the little thing?" / "on it.").
 *
 * THE TEST. Roll the sequence up from its tracks exactly as a rebuild does. A track word is
 * flagged when all of these hold:
 *   - it is in the roll-up, and the next rolled-up word comes from a DIFFERENT track and has a
 *     different speaker id (both ids set). That is the case where the roll-up writes the break
 *     itself, so the track's own break makes no difference to the sequence text;
 *   - its trailing on the track has a "\n";
 *   - it is not the last word of its clip. A clip's text conventionally ends its paragraph, and
 *     that break is part of the clip's text, not a speaker-change leftover. Left alone, so a word
 *     before a silence or spacer (always the last word of its clip) is never flagged either.
 * Not flagged, then: a break where the next rolled-up word is the same track's (a real paragraph
 * break; also when that next word is not the track's very next word because the merge dropped
 * some in between); a word the merge dropped (it is not in the sequence text at all, so nothing
 * says which kind of break it is); a change between two tracks with the same speaker, or a word
 * with no speaker id (the roll-up writes no break there, so the track's break is the only one);
 * a speaker change inside one track (a single recording with two voices: the track's own
 * transcript separates them with that break).
 *
 * Overlapping speech: where the merge interleaves the two tracks, every switch is a speaker
 * change and the roll-up writes a break at each, so a track break before an interjection is
 * flagged. That is the harmful case itself — remove the interjection and the break splits the
 * other speaker's sentence.
 *
 * Descript's own transcription also puts "\n" on track words at most speaker changes (about two
 * in three on a never-cleaned project). Those are flagged too, by the owner's decision: a
 * speaker-change break lives at the sequence level only. The app never writes one back down onto
 * a track while editing (only a re-transcription brings them back), and the invariant the fix
 * keeps holds for them as for the leftovers: a full rebuild of the sequence gives exactly the
 * same text before and after.
 *
 * FIX: one `setTrackTrailings` per track scene: each flagged word, named by recording time +
 * bare word, from the trailing it has to the same with its "\n" made a space. Only the clips
 * holding them are re-rendered, each from its own text; the recording's alignment, its own
 * transcript and the stored sequence text are untouched, and no sequence rebuild follows (a
 * partial rebuild re-merges around every changed word, and on a sequence last rolled up by an
 * older merge it re-picks crosstalk there). `lint --fix` records the edits as their own run
 * (op `lint:track-speaker-change-break`) whose rows carry the inverse, the same edit with each
 * word's trailings swapped; `descript revert --op lint:track-speaker-change-break` undoes it,
 * refusing every word that has since gone or changed. A track is left unfixed (reported,
 * `fixable: false`) when a flagged word's clip text does not render back from its own words
 * (drift, leading text): that clip cannot be changed word by word.
 */

import { plus } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import type { AlignmentWord, FormattedWord, ResolvedProject, ResolvedSequence, ResolvedTrack, Tau, TrackTau } from "../../types.js";
import type { SeqRefId, TrackRefId } from "../../id-types.js";
import { rollupInputs, rollUpTracks, rollupTracksOf } from "../../resolve-formatted-words.js";
import { resolvedAlignmentForTrack } from "../../active-words.js";
import { wordSliceIndex } from "../../word-slice.js";
import { isActiveAudioTau } from "../../coordinate-clock.js";
import { pairTextWithAlignment, renderFormattedWords } from "../../text/formatted-word.js";
import { sequenceLabel } from "../../doc-helpers.js";
import type { SeqT, TrackT } from "../../clock-types.js";
import { formatTimeTenths } from "../../utils.js";

/** One flagged word. */
export interface SpeakerChangeBreak {
  tauId: string;
  /** Index of the word in its clip's paired text. */
  index: number;
  bare: string;
  start: TrackT;
  /** Sequence time. */
  seqStart: SeqT;
  /** Its trailing on the track now (what the fix changes, and what the undo puts back). */
  trailing: string;
}

export interface TrackSpeakerChangeBreakPayload {
  sequenceMediaRefId: SeqRefId;
  trackMediaRefId: TrackRefId;
  sceneId: string;
  /** Sequence time of the first flagged word, for a row's position. */
  seqStart: SeqT;
  breaks: SpeakerChangeBreak[];
}

/** What the scan saw on one track of one sequence: every break it holds, and the flagged ones. */
export interface TrackBreakScan {
  sequence: ResolvedSequence;
  track: ResolvedTrack;
  /** Words with "\n" in their trailing, not last in their clip. */
  innerBreaks: number;
  /** Clip-final words with "\n" (the clip's own paragraph end; never flagged). */
  clipFinalBreaks: number;
  flagged: SpeakerChangeBreak[];
  /** Why the fix would leave this track alone; undefined when it can fix it. */
  unfixable?: string;
}

interface ClipWord {
  tau: Tau;
  index: number;
  last: boolean;
  word: FormattedWord<TrackT>;
}

const srcKey = (w: { startTime: number; bare: string }) => `${w.startTime}|${w.bare}`;
const rollKey = (w: { startTime: number; endTime: number; bare: string; speaker?: { speakerId: string } }) =>
  `${w.startTime}|${w.endTime}|${w.bare}|${w.speaker?.speakerId ?? ""}`;

/** A track's clips as the roll-up reads them: each audio clip's text paired with the words under it. */
function clipsOf(taus: TrackTau[], alignment: AlignmentWord<TrackT>[]): { tau: Tau; words: FormattedWord<TrackT>[] | null; roundTrips: boolean }[] {
  const wordsIn = wordSliceIndex(resolvedAlignmentForTrack(taus, alignment));
  const out: { tau: Tau; words: FormattedWord<TrackT>[] | null; roundTrips: boolean }[] = [];
  for (const tau of taus) {
    if (!isActiveAudioTau(tau)) continue;
    const seg = tau.audioSegment;
    const raw = wordsIn(seg.offset, plus(seg.offset, seg.duration));
    if (raw.length === 0) {
      // no words: nothing in it to flag or change
      out.push({ tau, words: [], roundTrips: !(tau.text?.string ?? "").trim() });
      continue;
    }
    let words: FormattedWord<TrackT>[] | null;
    try {
      words = pairTextWithAlignment(tau.text?.string ?? "", raw);
    } catch {
      words = null;
    }
    out.push({ tau, words, roundTrips: !!words && renderFormattedWords(words) === tau.text?.string });
  }
  return out;
}

/** "\n" (and the spaces around it) to one space; any punctuation the trailing carries stays. */
export const unbreak = (trailing: string): string => trailing.replace(/[ \t]*\n\s*/g, " ");

/** Find the leftover speaker-change breaks on every track of every multi-track sequence. */
export function scanSpeakerChangeBreaks(project: ResolvedProject): TrackBreakScan[] {
  const scans: TrackBreakScan[] = [];
  for (const seq of project.sequences) {
    if (seq.tracks.length < 2) continue;
    const reads = rollupTracksOf(seq);
    // the roll-up a rebuild runs (rebuildSequenceFromTracks)
    const rolled = rollUpTracks(reads);
    // which track each rolled-up word came from, and its word as the clip's text has it
    const origin = new Map<string, { track: number; fw: FormattedWord } | null>();
    rollupInputs(reads).forEach((inp, ti) => {
      for (const w of inp.alignment) {
        if (w.placeholder || !w.fw) continue;
        const k = rollKey({ startTime: w.startTime, endTime: w.endTime, bare: w.fw.bare, speaker: w.fw.speaker });
        origin.set(k, origin.has(k) ? null : { track: ti, fw: w.fw });
      }
    });

    const perTrack = seq.tracks.map((track) => {
      const clips = clipsOf(track.scene.timeline.superTau.taus, track.alignment);
      const where = new Map<string, ClipWord | null>();
      let innerBreaks = 0, clipFinalBreaks = 0;
      for (const c of clips) {
        if (!c.words) continue;
        c.words.forEach((w, i) => {
          const last = i === c.words!.length - 1;
          if (w.trailing.includes("\n")) {
            if (last) clipFinalBreaks++;
            else innerBreaks++;
          }
          const k = srcKey(w);
          where.set(k, where.has(k) ? null : { tau: c.tau, index: i, last, word: w });
        });
      }
      const stuck = new Set(clips.filter((c) => !c.roundTrips).map((c) => c.tau.id));
      return { track, where, stuck, innerBreaks, clipFinalBreaks, flagged: [] as SpeakerChangeBreak[] };
    });

    for (let i = 0; i + 1 < rolled.length; i++) {
      const here = origin.get(rollKey(rolled[i]));
      const next = origin.get(rollKey(rolled[i + 1]));
      if (!here || !next || here.track === next.track) continue;
      const a = rolled[i].speaker?.speakerId, b = rolled[i + 1].speaker?.speakerId;
      if (!a || !b || a === b) continue;
      if (!here.fw.trailing.includes("\n")) continue;
      const t = perTrack[here.track];
      const cw = t.where.get(srcKey(here.fw));
      if (!cw || cw.last) continue;
      t.flagged.push({ tauId: cw.tau.id, index: cw.index, bare: cw.word.bare, start: cw.word.startTime, seqStart: rolled[i].startTime, trailing: cw.word.trailing });
    }
    for (const t of perTrack) {
      const stuck = t.flagged.filter((b) => t.stuck.has(b.tauId)).length;
      const unfixable = stuck ? `${stuck} of them in clips whose text does not render back from its own words` : undefined;
      scans.push({ sequence: seq, track: t.track, innerBreaks: t.innerBreaks, clipFinalBreaks: t.clipFinalBreaks, flagged: t.flagged, unfixable });
    }
  }
  return scans;
}

/** The fix for one track scene: its flagged words' "\n" made a space, nothing else. */
export function stripEdit(trackMediaRefId: TrackRefId, sceneId: string, breaks: SpeakerChangeBreak[]): Edit {
  return {
    type: "setTrackTrailings",
    trackMediaRefId,
    sceneId,
    words: breaks.map((b) => ({ startTime: b.start, bare: b.bare, from: b.trailing, to: unbreak(b.trailing) })),
  };
}

export const trackSpeakerChangeBreakRule = defineRule({
  name: "track-speaker-change-break",
  description:
    "A track word carries a paragraph break at a speaker change. The roll-up writes that break into the sequence text itself; on the track it is a leftover (from putting a cleaned transcript back) that turns into a mid-sentence paragraph break once a cut removes the other speaker's word. Fix: a space instead, on the track; the sequence text is unchanged.",
  class: "assertion",
  autoFix: true,
  // Opt-in (named: `lint --fix --rule track-speaker-change-break`) until it is made automatic.
  fixOptIn: true,
  // A full roll-up per run (~0.5 s on an episode): not on every editor relint.
  cliOnly: true,
  needs: ["project"],

  check({ project }) {
    const issues: Issue<"track-speaker-change-break">[] = [];
    for (const s of scanSpeakerChangeBreaks(project)) {
      if (s.flagged.length === 0) continue;
      const name = s.track.scene.name ?? s.track.mediaRef.id;
      const eg = s.flagged.slice(0, 3).map((b) => `"${b.bare}" @seq ${formatTimeTenths(b.seqStart)}`).join(", ");
      issues.push({
        rule: "track-speaker-change-break",
        severity: "warn",
        message:
          `track "${name}": ${s.flagged.length} of its ${s.innerBreaks} paragraph breaks sit where the other speaker comes in — ` +
          `the roll-up writes those itself, and on the track each becomes a mid-sentence break if the other speaker's word is cut (${eg})` +
          (s.unfixable ? `; not auto-fixed: ${s.unfixable}` : ""),
        location: `sequence "${sequenceLabel(s.sequence)}" track "${name}"`,
        fixable: !s.unfixable,
        data: {
          sequenceMediaRefId: s.sequence.mediaRef.id,
          trackMediaRefId: s.track.mediaRef.id,
          sceneId: s.track.scene.id,
          seqStart: s.flagged[0].seqStart,
          breaks: s.flagged,
        },
      });
    }
    return issues;
  },

  // No rebuildSequenceAlignment: the sequence text does not change (the roll-up writes these
  // breaks itself), and a rebuild could only change something else.
  fix(_project, issues) {
    // one edit per track scene: a scene in two sequences is reported for each, with the same words
    const byScene = new Map<string, { ref: TrackRefId; breaks: Map<string, SpeakerChangeBreak> }>();
    for (const i of issues) {
      if (!i.fixable) continue;
      const e = byScene.get(i.data.sceneId) ?? { ref: i.data.trackMediaRefId, breaks: new Map() };
      for (const b of i.data.breaks) e.breaks.set(srcKey({ startTime: b.start, bare: b.bare }), b);
      byScene.set(i.data.sceneId, e);
    }
    return [...byScene].map(([sceneId, e]) => stripEdit(e.ref, sceneId, [...e.breaks.values()]));
  },
});
