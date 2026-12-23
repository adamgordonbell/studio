/**
 * Rule: seq-stored-vs-rebuilt (assertion)
 *
 * A combined sequence's STORED alignment must match what re-deriving it from
 * the per-track transcripts produces. There is one derivation
 * (`rebuildSequenceFromTracks`); `create-project` writes L3 through it and
 * every edit path re-runs it, so stored and rebuilt are supposed to be equal.
 * Where they aren't, the stored L3 is carrying words the tracks don't support
 * or missing words they do.
 *
 * Why this rule has to exist: the stored combined alignment is what `build`
 * matches a draft against and what a composition reads, but nothing used to
 * show it. `dump --sequence` silently rebuilt in memory before printing, so a
 * project whose stored L3 had drifted still dumped a clean transcript. On
 * one episode that hid a 4.5% gap for four days — draft lines placed against words
 * that were in the transcript, in the tracks, and absent from the alignment,
 * which surfaced only as ~20 mystery SILENT lines at build time. `dump` now
 * reports what is stored, and this rule is where the divergence gets named.
 *
 * The re-derivation is our roll-up (the app's merge, lib/text/app-rollup.ts, on our inputs:
 * ROLLUP_VERSION 3, docs/app-rollup.md "Energy"). Where every track clip is on the 0.1 s grid it
 * is the app's to the byte, so an app-written sequence rebuilds to what is stored; off the grid
 * the app's truncated energy picks some crosstalk words differently from ours, and so does a
 * project last rolled up by our older merge (before 2026-10-25). Those choices are normal and
 * not checked. What must hold for ANY valid merge:
 *   - every stored word is a word one of the tracks plays there (no invented words);
 *   - every track word missing from the stored alignment overlaps another speaker's
 *     stored word (it was dominated), never a gap with nobody else talking — the
 *     same failure mode. Below the threshold this one stays quiet: an older roll-up's
 *     choices can leave a few (the app's own merge swallows a solo word now and then, and
 *     the rebuild reproduces that, so it no longer shows here).
 *
 * Threshold: reported as a word-count delta plus a first-divergence sample
 * rather than an exact-equality assertion. `reconcilePreservingEnds` reuses
 * value-equal entries, so equality is the expectation, but timing-derived
 * values can differ in the last decimal; the comparison is on the word
 * sequence, not on times.
 *
 * Cost: the words are compared first, and the roll-up is made only for a sequence that is about to be
 * reported (`mergeFaults`). All it can do is excuse a missing word, so while too few are missing to
 * report and none is invented, its answer changes nothing. It writes to no document.
 *
 * Fix: a partial rebuildSequenceAlignment seeded with a span around each missing or
 * invented word — re-merges only those spots and refreshes the comp text over them.
 * NOT a full re-merge: on a sequence last rolled up by our older merge, a full re-merge
 * also flips every crosstalk choice elsewhere (observed 2026-12-03: ~100 comp clips per
 * composition changed words, "110 that compresses" dropped from shipped draft2), and the
 * earlier full + preserveCompText form left ~470 comp clips drifted.
 */

import { plus } from "../../clock-types.js";
import type { SeqT } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import { playedWordsInSeqTime } from "../../store/partial-rebuild.js";
import { trackReads } from "../../store/track-reads.js";
import { rollUpTracks } from "../../resolve-formatted-words.js";
import { formatTimeTenths } from "../../utils.js";
import type { AlignmentWord, FormattedWord } from "../../types.js";
import type { SeqRefId } from "../../id-types.js";

/** How many diverging words to name in the message. */
const SAMPLE = 3;
/** Padding around each missing/invented word for the repair splice (seconds). */
const REPAIR_PAD = 0.5;
/** Two words are the same when they have the same text and start within this (seconds): stored and
 *  track timings differ in the last decimals, more where the app re-aligned. */
const SAME_S = 0.3;
/** Another speaker's stored word this close to a missing one dominated it (seconds). */
const NEAR_S = 0.3;
/** The share of the track words that may be missing or invented before it is an error. */
const TOLERATED = 0.005;

export interface SeqStoredVsRebuiltPayload {
  sequenceMediaRefId: SeqRefId;
  /** Padded spans of the missing and unsupported words (sequence clock). */
  spans: [SeqT, SeqT][];
}

interface Placed<W> { w: W; text: string; start: number }

const norm = (x: string | undefined) => (x ?? "").toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");

/** Words by the second they start in; `around(t)` is every word of that second and the two beside it. */
function bySecond<W extends { startTime: SeqT }>(words: readonly W[], textOf: (w: W) => string | undefined) {
  const seconds = new Map<number, Placed<W>[]>();
  for (const w of words) {
    const k = Math.floor(w.startTime);
    const placed = { w, text: norm(textOf(w)), start: w.startTime };
    const at = seconds.get(k);
    if (at) at.push(placed);
    else seconds.set(k, [placed]);
  }
  const some = (t: number, test: (x: Placed<W>) => boolean): boolean => {
    const k = Math.floor(t);
    return [k - 1, k, k + 1].some((s) => seconds.get(s)?.some(test));
  };
  return {
    has: (text: string, t: number) => some(t, (x) => Math.abs(x.start - t) < SAME_S && x.text === text),
    some,
  };
}

/** What makes a stored alignment no valid merge of its tracks, or null when it is one. */
export interface MergeFaults {
  /** track words missing with no other speaker over them */
  lost: FormattedWord<SeqT>[];
  /** stored words no track plays */
  invented: AlignmentWord<SeqT>[];
  /** how many words our own merge keeps */
  rebuiltCount: number;
  /** too many of them to be an older merge's choices */
  bad: boolean;
}

/**
 * Compare a sequence's `stored` words with its `tracks`' words (both on the sequence clock).
 * `rollUp` is our own merge of those tracks, asked for only when its answer can matter: a word it
 * drops too was dominated by energy (the other mic louder, with or without a transcribed word),
 * which any valid merge may do. So the words missing without it are at least the ones missing with it.
 */
export function mergeFaults(tracks: readonly (readonly FormattedWord<SeqT>[])[], stored: readonly AlignmentWord<SeqT>[], rollUp: () => readonly FormattedWord<SeqT>[]): MergeFaults | null {
  const played = tracks.flat();
  const tolerated = TOLERATED * played.length;
  const playedAt = bySecond(played, (w) => w.bare);
  const invented = stored.filter((w) => !playedAt.has(norm(w.word), w.startTime));
  const storedAt = bySecond(stored, (w) => w.word);
  const missing = played.filter((w) => {
    if (storedAt.has(norm(w.bare), w.startTime)) return false;
    const sp = w.speaker?.speakerId;
    return !storedAt.some(w.startTime, ({ w: x }) => x.speaker?.speakerId !== sp && x.startTime < w.endTime + NEAR_S && x.endTime > w.startTime - NEAR_S);
  });
  // A handful of missing words and nothing invented is the app's own roll-up: it drops a
  // few words the tracks still have (observed 2026-10-23: 36 solo words — "We have not
  // seen" lost "We"). The audio plays them; only the script is a word short. Not a problem.
  if (invented.length === 0 && missing.length <= tolerated) return null;
  const rebuilt = rollUp();
  const rebuiltAt = bySecond(rebuilt, (w) => w.bare);
  const lost = missing.filter((w) => rebuiltAt.has(norm(w.bare), w.startTime));
  const bad = lost.length + invented.length > tolerated;
  return invented.length === 0 && !bad ? null : { lost, invented, rebuiltCount: rebuilt.length, bad };
}

export const seqStoredVsRebuiltRule = defineRule({
  name: "seq-stored-vs-rebuilt",
  description:
    "A sequence's stored combined alignment must equal a fresh roll-up from its tracks — a gap is words build can never match.",
  class: "assertion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  needs: ["project"],
  check({ project }) {
    const issues: Issue<"seq-stored-vs-rebuilt">[] = [];
    for (const seq of project.sequences) {
      const location = `sequence ${seq.mediaRef.id.slice(0, 8)}`;
      const stored = seq.alignment ?? [];
      let faults: MergeFaults | null;
      try {
        faults = mergeFaults(playedWordsInSeqTime(seq), stored, () => rollUpTracks(trackReads(seq)));
      } catch (e) {
        issues.push({
          rule: "seq-stored-vs-rebuilt",
          severity: "warn",
          message: `could not re-derive sequence from tracks: ${(e as Error).message}`,
          location,
          fixable: false,
        });
        continue;
      }
      if (!faults) continue;
      const { lost, invented, rebuiltCount, bad } = faults;
      const sample = [
        ...lost.slice(0, SAMPLE).map((w) => `missing "${w.bare}" @seq ${formatTimeTenths(w.startTime)}`),
        ...invented.slice(0, SAMPLE).map((w) => `unsupported "${w.word}" @seq ${formatTimeTenths(w.startTime)}`),
      ].join(", ");
      issues.push({
        rule: "seq-stored-vs-rebuilt",
        // one episode's gap was 4.5% of words; a handful is a merge or re-alignment difference.
        // Only a real gap is auto-fixable: the fix is a full re-merge, which replaces every
        // stored crosstalk choice (with our rule, but a warn is no reason to touch them).
        severity: bad ? "error" : "warn",
        message:
          `stored alignment (${stored.length} words) is not a valid merge of its tracks: ` +
          `${lost.length} track word(s) missing with no other speaker over them, ${invented.length} word(s) no track plays ` +
          `(our full re-merge: ${rebuiltCount}); ${sample}`,
        location,
        fixable: bad,
        data: {
          sequenceMediaRefId: seq.mediaRef.id,
          spans: [...lost, ...invented].map((w) => [plus(w.startTime, -REPAIR_PAD), plus(w.endTime, REPAIR_PAD)] as [SeqT, SeqT]),
        },
      });
    }

    return issues;
  },

  fix(_project, issues) {
    const edits: Edit[] = [];
    for (const issue of issues) {
      // a warn-level gap is a few words of an older roll-up — not worth re-merging the sequence
      if (!issue.fixable) continue;
      const d = issue.data;
      if (!d?.sequenceMediaRefId || !d.spans?.length) continue;
      edits.push({
        type: "rebuildSequenceAlignment",
        sequenceMediaRefId: d.sequenceMediaRefId,
        spans: d.spans,
      });
    }
    return edits;
  },
});
