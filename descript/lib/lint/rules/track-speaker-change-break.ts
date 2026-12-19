/**
 * Rule: track-speaker-change-break (assertion; document only)
 *
 * A paragraph break ("\n" on a word's `trailing`) at a speaker change belongs to the SEQUENCE
 * text: the roll-up writes one after every word whose next combined word is another speaker's
 * (appRollupForSequence), whatever the track says. A break inside one speaker's run is a real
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
 * in three on a never-cleaned project). Those are flagged too. The invariant the fix keeps — a
 * full rebuild of the sequence gives exactly the same text before and after — holds for them for
 * the same reason, so removing them is safe for the sequence as it stands. What changes is what a
 * LATER cut shows: with the other speaker's word removed, the app would have shown that native
 * break; after the fix the turn runs on. That is the point of the fix for the leftovers, and for
 * a native break it trades a paragraph the transcriber guessed for the run-on.
 *
 * FIX: one `setTrackWords` per track, the words rebuilt from each clip's own text with only the
 * flagged trailings changed ("\n" → " "). No sequence rebuild follows (see `fix`). A
 * track is left unfixed (reported, `fixable: false`) when the edit could change anything else:
 *   - its recording backs more than one track scene (setTrackWords re-renders every scene and
 *     standalone transcript of the recording from one word list; the other scenes' text is
 *     their own);
 *   - a clip's text does not re-render from its own words exactly (drift, leading text): the
 *     edit renders every clip from words, so that clip would change;
 *   - a clip word is also in another clip (a recording played twice).
 * Alignment words outside every clip are carried through, spelled as the recording's own
 * transcript has them (a word no transcript holds: the track is not fixed), so the recording keeps its words where no clip plays. That standalone
 * transcript is re-rendered from the same words, as with every setTrackWords: it loses the same
 * breaks, and where it disagreed with the clip text (or was empty) it takes the clip text.
 */

import { defineRule, type Issue } from "../types.js";
import { setTrackWordsEdit, type Edit } from "../../store/types.js";
import type { AlignmentWord, FormattedWord, ResolvedProject, ResolvedSequence, ResolvedTrack, Tau } from "../../types.js";
import type { SeqRefId, TrackRefId } from "../../id-types.js";
import type { TrackWord } from "../../text-layer.js";
import { appRollupInputs, formattedWordsForSequence, formattedWordsForTrack } from "../../resolve-formatted-words.js";
import { resolvedAlignmentForTrack, activeWordsInRange } from "../../refresh-composition.js";
import { pairTextWithAlignment, renderFormattedWords } from "../../text/formatted-word.js";
import { sliceFormattedWords } from "../../text/resolve-formatted-words.js";
import { sequenceLabel } from "../../doc-helpers.js";
import { formatTimeTenths } from "../../utils.js";

/** One flagged word. */
export interface SpeakerChangeBreak {
  tauId: string;
  /** Index of the word in its clip's paired text. */
  index: number;
  bare: string;
  /** Track (source) time. */
  start: number;
  /** Sequence time. */
  seqStart: number;
}

export interface TrackSpeakerChangeBreakPayload {
  sequenceMediaRefId: SeqRefId;
  trackMediaRefId: TrackRefId;
  sceneId: string;
  /** Sequence time of the first flagged word, for a row's position. */
  seqStart: number;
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
  word: FormattedWord;
}

const srcKey = (w: { startTime: number; bare: string }) => `${w.startTime}|${w.bare}`;
const rollKey = (w: { startTime: number; endTime: number; bare: string; speaker?: { speakerId: string } }) =>
  `${w.startTime}|${w.endTime}|${w.bare}|${w.speaker?.speakerId ?? ""}`;

/** A track's clips as the roll-up reads them: each audio clip's text paired with the words under it. */
function clipsOf(taus: Tau[], alignment: AlignmentWord[]): { tau: Tau; words: FormattedWord[] | null; roundTrips: boolean }[] {
  const resolved = resolvedAlignmentForTrack(taus, alignment);
  const out: { tau: Tau; words: FormattedWord[] | null; roundTrips: boolean }[] = [];
  for (const tau of taus) {
    const seg = tau.audioSegment;
    if (!seg?.mediaRefId || tau.isScriptClip || tau.isBlocked) continue;
    const raw = activeWordsInRange(resolved, seg.offset, seg.offset + seg.duration);
    if (raw.length === 0) {
      // no words: setTrackWords leaves a clip like this alone when its text is blank
      out.push({ tau, words: [], roundTrips: !(tau.text?.string ?? "").trim() });
      continue;
    }
    let words: FormattedWord[] | null;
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
    const reads = seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies }));
    // the roll-up a rebuild runs (rebuildSequenceFromTracks)
    const rolled = formattedWordsForSequence(reads.map((r, i) => ({ ...r, formattedWords: seq.tracks[i].formattedWords })));
    // which track each rolled-up word came from, and its word as the clip's text has it
    const origin = new Map<string, { track: number; fw: FormattedWord } | null>();
    appRollupInputs(reads).forEach((inp, ti) => {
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
      let unfixable: string | undefined;
      const consumers = project.tracks.filter((t) => t.mediaRef.id === track.mediaRef.id).length;
      if (consumers > 1) unfixable = `its recording backs ${consumers} track scenes, and the fix would rewrite them all from this one`;
      else if (clips.some((c) => !c.roundTrips)) unfixable = `${clips.filter((c) => !c.roundTrips).length} clip(s) whose text does not re-render from its own words`;
      else if ([...where.values()].some((v) => v === null)) unfixable = "a word sits in two clips (the recording plays twice)";
      return { track, where, innerBreaks, clipFinalBreaks, unfixable, flagged: [] as SpeakerChangeBreak[] };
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
      t.flagged.push({ tauId: cw.tau.id, index: cw.index, bare: cw.word.bare, start: cw.word.startTime, seqStart: rolled[i].startTime });
    }
    for (const t of perTrack) {
      scans.push({ sequence: seq, track: t.track, innerBreaks: t.innerBreaks, clipFinalBreaks: t.clipFinalBreaks, flagged: t.flagged, unfixable: t.unfixable });
    }
  }
  return scans;
}

/** The track's words with the flagged breaks taken off: every clip's own words (its text
 *  exactly), plus the recording's words no clip plays, as the recording's own transcript has
 *  them. Null when that cannot cover the recording's alignment word for word (the edit would
 *  then drop words from it). Every word is one the resolver already made a track word
 *  (lib/text-layer.ts); only its `trailing` is set here. */
export function unbrokenTrackWords(project: ResolvedProject, track: ResolvedTrack, breaks: SpeakerChangeBreak[]): TrackWord[] | null {
  const drop = new Set(breaks.map((b) => `${b.tauId}|${b.index}`));
  const words: TrackWord[] = [];
  const inClip = new Set<string>();
  // track.formattedWords is the clips' paired words end to end, with the seams patched
  // ("" → " " between clips, the last word's trailing cleared); each clip's own trailing goes back.
  let k = 0;
  for (const c of clipsOf(track.scene.timeline.superTau.taus, track.alignment)) {
    if (!c.words) return null;
    for (let i = 0; i < c.words.length; i++, k++) {
      const w = c.words[i], tw = track.formattedWords[k];
      if (!tw || tw.startTime !== w.startTime || tw.bare !== w.bare) return null;
      inClip.add(srcKey(w));
      words.push({ ...tw, trailing: drop.has(`${c.tau.id}|${i}`) ? unbreak(w.trailing) : w.trailing });
    }
  }
  // The words no clip plays: the edit re-renders the recording's own transcript from this list too.
  const own = new Map<string, TrackWord>();
  for (const tr of project.doc.transcripts ?? []) {
    if (tr.transcriptVoiceoverRefId !== track.mediaRef.id) continue;
    for (const w of formattedWordsForTrack(tr.timeline?.superTau?.taus ?? [], track.alignment)) own.set(srcKey(w), w);
  }
  for (const a of track.alignment) {
    const key = srcKey({ startTime: a.startTime, bare: a.word });
    if (inClip.has(key)) continue;
    const w = own.get(key);
    if (!w) return null;
    words.push(w);
  }
  return words.sort((x, y) => x.startTime - y.startTime);
}

/** The last check before the edit: setTrackWords re-renders each clip from the words its span
 *  takes (sliceFormattedWords), so every clip must come out as its own text with only the flagged
 *  breaks changed. A recording word no clip pairs with but a clip's span still takes (a
 *  zero-length word, a word on the occupancy edge) would land in that clip's text. Returns what
 *  would differ, or undefined. */
export function clipsRenderedOtherwise(track: ResolvedTrack, words: TrackWord[], breaks: SpeakerChangeBreak[]): string | undefined {
  const drop = new Set(breaks.map((b) => `${b.tauId}|${b.index}`));
  for (const c of clipsOf(track.scene.timeline.superTau.taus, track.alignment)) {
    const seg = c.tau.audioSegment!;
    const want = renderFormattedWords((c.words ?? []).map((w, i) => (drop.has(`${c.tau.id}|${i}`) ? { ...w, trailing: unbreak(w.trailing) } : w)));
    const inTau = sliceFormattedWords(words, seg.offset, seg.duration);
    if (inTau.length === 0 && !(c.tau.text?.string ?? "").trim()) continue; // a blank wordless clip is left alone
    const got = renderFormattedWords(inTau);
    if (got !== want) return `clip ${c.tau.id.slice(0, 8)} would re-render as ${JSON.stringify(got.slice(0, 60))}, not ${JSON.stringify(want.slice(0, 60))}`;
  }
  return undefined;
}

export const trackSpeakerChangeBreakRule = defineRule({
  name: "track-speaker-change-break",
  description:
    "A track word carries a paragraph break at a speaker change. The roll-up writes that break into the sequence text itself; on the track it is a leftover (from putting a cleaned transcript back) that turns into a mid-sentence paragraph break once a cut removes the other speaker's word. Fix: a space instead, on the track; the sequence text is unchanged.",
  class: "assertion",
  autoFix: true,
  // Opt-in until the owner decides on Descript's own breaks (flagged too), and while the fix
  // re-renders each recording's own transcript and has no History row to undo it.
  fixOptIn: true,
  // A full roll-up per run (~0.5 s on an episode): not on every editor relint.
  cliOnly: true,
  needs: ["project"],

  check({ project }) {
    const issues: Issue<"track-speaker-change-break">[] = [];
    for (const s of scanSpeakerChangeBreaks(project)) {
      if (s.flagged.length === 0) continue;
      const name = s.track.scene.name ?? s.track.mediaRef.id;
      const eg = s.flagged.slice(0, 3).map((b) => `"${b.bare}" @${formatTimeTenths(b.seqStart)}`).join(", ");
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

  // No rebuildSequenceAlignment after the track edits, unlike other setTrackWords callers: the
  // sequence text does not change (the roll-up writes these breaks itself), and a rebuild could
  // only change something else. A partial rebuild re-merges around every changed word, and on a
  // sequence last rolled up by an older merge it re-picks crosstalk there (on the two-speaker
  // fixture: "It's,\nthe scoring" became "It's, it,\nscoring").
  fix(project, issues) {
    const edits: Edit[] = [];
    for (const issue of issues) {
      if (!issue.fixable) continue;
      const d = issue.data;
      const track = project.tracks.find((t) => t.mediaRef.id === d.trackMediaRefId && t.scene.id === d.sceneId);
      if (!track) continue;
      const words = unbrokenTrackWords(project, track, d.breaks);
      const off = words ? clipsRenderedOtherwise(track, words, d.breaks) : "its words do not cover the recording's alignment (a word no clip and no transcript of the recording holds)";
      if (off || !words) {
        console.warn(`track-speaker-change-break: track "${track.scene.name ?? track.mediaRef.id}" not fixed — ${off}`);
        continue;
      }
      edits.push(setTrackWordsEdit(track.mediaRef.id, words));
    }
    return edits;
  },
});
