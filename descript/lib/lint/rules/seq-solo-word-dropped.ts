/**
 * Rule: seq-solo-word-dropped (assertion)
 *
 * A sequence's combined text is a merge of its tracks' words, and where two speakers talk at
 * once the merge keeps one of them. That choice is expected. This rule reports the other kind
 * of loss: a word that is on a track, is NOT in the combined text, and has no word from another
 * speaker anywhere near it — nobody was talking over it, the merge dropped it anyway.
 *
 * The app's merge (lib/text/app-rollup.ts) does this by design: a silent 0.25 s gap placeholder
 * on the other track can win a step and swallow a word that starts before it ends, and the
 * previous speaker's one-second grace can take the floor from a word said just before theirs
 * (docs/app-rollup.md "Swallowed words"). It gets worse as tracks gain clips: on one episode's rebuild
 * it was 69 words on a fresh project and 198 after the crosstalk spread.
 *
 * It matters because `build` matches a draft against the combined text. A word missing there
 * cannot be placed, so the line is cut around it — a clipped or missing word in the edit that
 * no later step put there.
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
    "A word is on a track, missing from the sequence's combined text, and nobody was talking over it — the track merge dropped it. `build` matches against the combined text, so the word cannot be placed.",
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
            message: `${mss(run[0].startTime)} ${track}: “${text}” is on the track but not in the sequence text, and nobody is talking over it`,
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
