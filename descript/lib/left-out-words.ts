/**
 * left-out-words.ts — words on a track that are in no sequence text, though nobody talked over them.
 *
 *   in      a resolved project
 *   out     each run of them: its track, its words, its place on the sequence
 *   owns    what counts as talked over, and which words are one run
 *   not     whether one is wrong. The merge leaves them out by design: the other speaker pauses but holds
 *           the floor, and a short word said in the pause ("Okay", "Yeah") stays out of the text
 *           (docs/app-rollup.md, "Words the merge leaves out though nobody talked over them")
 *
 * A fix run counts them (cli/fix-run.ts): an edit that adds track clips, a spread above all, gives the merge
 * more placeholders, and a rising count means it took words out of the text that were in it.
 *
 * Fillers (um, uh) are not reported.
 */
import { TimeIndex } from "./time-index.js";
import { playedWordsInSeqTime } from "./store/partial-rebuild.js";
import type { SeqT } from "./clock-types.js";
import type { ResolvedProject } from "./types.js";

/** Words of one track, under a second apart. */
export interface LeftOut {
  track: string;
  start: SeqT;
  end: SeqT;
  words: string;
}

/** how close another speaker's word must be to count as talking over this one */
const NEAR_S = 0.05;
/** dropped words on one track this close together are one run */
const RUN_GAP_S = 1;
/** a track word and a sequence word this close in start time are the same word. The times are
 *  the same numbers reached by different sums (a track's clips vs the stored alignment), so
 *  they differ by float noise (lib/time-index.ts). */
const SAME_S = 0.01;
const FILLERS = new Set(["um", "uh", "uhm", "mm", "mmm", "hmm", "mhm"]);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function leftOutWords(project: Pick<ResolvedProject, "sequences">): LeftOut[] {
  const out: LeftOut[] = [];
  for (const seq of project.sequences) {
    if (seq.tracks.length < 2) continue;
    const per = playedWordsInSeqTime(seq);
    const kept = new TimeIndex<true>(SAME_S); // by speaker|word
    for (const w of seq.formattedWords) {
      const n = norm(w.bare);
      if (n) kept.add(`${w.speaker?.speakerId}|${n}`, w.startTime, true);
    }
    const isKept = (speakerId: string | undefined, n: string, t: number) => kept.near(`${speakerId}|${n}`, t).length > 0;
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
        out.push({ track: seq.tracks[ti].scene.name ?? seq.tracks[ti].mediaRef.id, start: run[0].startTime, end: run[run.length - 1].endTime, words: run.map((w) => w.bare).join(" ") });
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
  return out;
}
