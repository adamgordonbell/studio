/**
 * Rule: seq-solo-word-dropped (assertion, info tier)
 *
 * A word that is on a speaker's track, is not in the sequence's combined text, and has no word from
 * another speaker over it.
 *
 * EXPECTED, NOT A BUG. The roll-up is the app's own merge (lib/text/app-rollup.ts), and it leaves
 * such a word out two ways (docs/app-rollup.md, "Words the merge leaves out though nobody talked over
 * them"):
 *   - holding the floor: the other speaker pauses but talks again within 1 s and is louder over the
 *     next 0.5 s, so the pause stays theirs and a short word said in it ("Okay", "Yeah") is skipped;
 *   - a gap placeholder: the other track's silent 0.25 s placeholder wins a step and swallows a word
 *     that starts before it ends.
 * We keep that behaviour on purpose; the doc says why.
 *
 * What a row means downstream:
 *   - The word is in no text layer (sequence, transcript.md, draft, composition text), so
 *     `descript check` passes: its links compare text with text.
 *   - A composition clip plays everything in its span, so the word still PLAYS where a clip covers
 *     it. Usually a backchannel in a pause, which sounds natural; sometimes a real word or a repeat.
 *   - `build` matches drafts against the combined text, so it cannot place the word on purpose.
 *
 * Why it is a rule at all: a fix run watches its count (REGRESSION_RULES in lib/fst/fix-ops.ts). An
 * edit that adds track clips (a spread) gives the merge more placeholders; a rising count means an
 * edit took words out of the text that were in it before. On one episode's rebuild it was 69 words
 * on a fresh project and 198 after the crosstalk spread.
 *
 * One row per run of dropped words (same track, under a second apart). Fillers (um, uh) are
 * not reported.
 */

import { defineRule, type Issue } from "../types.js";
import { sequenceLabel } from "../../doc-helpers.js";
import { trackWordsInSeqTime } from "../../store/sequence-alignment.js";

export interface SeqSoloWordDroppedPayload {
  /** the sequence's combined ref */
  mediaRefId: string;
  /** the track the words are on */
  track: string;
  /** where, on the sequence clock (plain numbers, as the other sequence-clock rows) */
  seqStart: number;
  seqEnd: number;
  words: string;
  wordCount: number;
}

/** how close another speaker's word must be to count as talking over this one */
const NEAR_S = 0.05;
/** dropped words on one track this close together are one row */
const RUN_GAP_S = 1;
/** a track word and a sequence word this close in start time are the same word. The times are
 *  the same numbers reached by different sums (a track's clips vs the stored alignment), so
 *  they differ by float noise; a key of `toFixed(2)` split them whenever a time sat on a
 *  half-hundredth (most do: the aligner's times end in 5 ms), and any edit that re-split a clip
 *  reported every such word after it on the track as dropped. */
const SAME_S = 0.01;
const FILLERS = new Set(["um", "uh", "uhm", "mm", "mmm", "hmm", "mhm"]);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

export const seqSoloWordDroppedRule = defineRule({
  name: "seq-solo-word-dropped",
  description:
    "A word is on a track but the merge leaves it out of the sequence text, though nobody talked over it: expected (the other speaker held the floor, or a gap placeholder swallowed it; docs/app-rollup.md). It still plays wherever a clip covers it.",
  class: "assertion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)
  needs: ["project"],

  check({ project }) {
    const issues: Issue<"seq-solo-word-dropped">[] = [];
    for (const seq of project.sequences) {
      if (seq.tracks.length < 2) continue;
      const per = trackWordsInSeqTime(seq);
      const kept = new Map<string, number[]>(); // speaker|word → start times, in order
      for (const w of seq.formattedWords) {
        const n = norm(w.bare);
        if (!n) continue;
        const k = `${w.speaker?.speakerId}|${n}`;
        const at = kept.get(k);
        if (at) at.push(w.startTime);
        else kept.set(k, [w.startTime]);
      }
      const isKept = (speakerId: string | undefined, n: string, t: number) => {
        const at = kept.get(`${speakerId}|${n}`);
        if (!at) return false;
        let lo = 0, hi = at.length; // first start ≥ t - SAME_S
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (at[mid] < t - SAME_S) lo = mid + 1;
          else hi = mid;
        }
        return lo < at.length && at[lo] <= t + SAME_S;
      };
      per.forEach((words, ti) => {
        const others = per
          .filter((_, i) => i !== ti)
          .flat()
          .filter((w) => norm(w.bare))
          .sort((a, b) => a.startTime - b.startTime);
        let oi = 0;
        let run: typeof words = [];
        const flush = () => {
          if (!run.length) return;
          const track = seq.tracks[ti].scene.name ?? seq.tracks[ti].mediaRef.id;
          const text = run.map((w) => w.bare).join(" ");
          issues.push({
            rule: "seq-solo-word-dropped",
            severity: "warn",
            message: `${mss(run[0].startTime)} ${track}: “${text}” is on the track but the merge leaves it out of the text (expected: a word in the other speaker's turn, or swallowed by a gap); it plays wherever a clip covers it`,
            location: `sequence "${sequenceLabel(seq)}"`,
            fixable: false,
            data: { mediaRefId: seq.mediaRef.id, track, seqStart: run[0].startTime, seqEnd: run[run.length - 1].endTime, words: text, wordCount: run.length },
          });
          run = [];
        };
        for (const w of words) {
          const n = norm(w.bare);
          if (!n || FILLERS.has(n) || isKept(w.speaker?.speakerId, n, w.startTime)) continue;
          // any other-speaker word within NEAR_S of this one? (others is sorted; words are in order)
          while (oi < others.length && others[oi].endTime < w.startTime - NEAR_S - 5) oi++;
          let over = false;
          for (let j = oi; j < others.length && others[j].startTime < w.endTime + NEAR_S; j++) {
            if (others[j].endTime > w.startTime - NEAR_S) { over = true; break; }
          }
          if (over) continue;
          if (run.length && w.startTime - run[run.length - 1].endTime > RUN_GAP_S) flush();
          run.push(w);
        }
        flush();
      });
    }
    return issues;
  },
});
