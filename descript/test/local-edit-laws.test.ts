/**
 * An edit to a span changes the sequence's text only near it (docs/text-and-rollup-laws.md, "How far").
 * On stored texts, most of them written by the app, so not what our own merge writes: a spread, words put
 * in, and a word replaced, at random places.
 *
 * The bound, for every word of the text that is new, gone, spelt or spaced otherwise:
 *   - it is within PAD of the span, or in a run of overlapping words that is; or
 *   - it is in a run of words our merge of the tracks now picks otherwise than before, however far that is.
 * The second is the merge's own reach. There is no number for it; what was measured is held below.
 */
import { describe, expect, it } from "vitest";
import { asTrack, type SeqT } from "../lib/clock-types.js";
import { recordedWordKey, patchRecordingEdit, recordingWords, setTrackWordsEdit } from "../lib/recording-words.js";
import { rollUpTracks, rollupTracksOf, seqTimeToSourceTime } from "../lib/resolve-formatted-words.js";
import { computeSpreadEdits } from "../lib/spread-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { playedWordsInSeqTime } from "../lib/store/partial-rebuild.js";
import type { Edit } from "../lib/store/types.js";
import type { FormattedWord, ResolvedProject, ResolvedSequence } from "../lib/types.js";
import { withInsertedWords } from "../lib/insert-words.js";
import { numbers, oneOf, type Next } from "./conversation.js";
import { backup } from "./exact-fixtures.js";
import { tick } from "./tick.js";
import { sliceEdit, WHOLE } from "./ui-edit-slice.js";

/** s: what is merged again on each side of an edit (SPLICE_PAD), and as much for what a pause is worth. */
const PAD = 1;
/** s: more than the furthest our own merge has been seen to change its mind after an edit of these fixtures
 *  (31 s, after words put into 112). */
const MERGE_REACH = 40;

const EPISODES: [string, () => Promise<ResolvedProject>][] = [
  ["the slice of ui-edit", async () => sliceEdit()],
  ["120", () => backup("120/120-sequence.debackup")],
  // not run on 116, whose narration plays straight from its recordings: 112, which plays it through a sequence, is the nearest
  ...(WHOLE ? ([["112", () => backup("112/112.debackup")]] as [string, () => Promise<ResolvedProject>][]) : []),
];

/** An edit of a span of the sequence: from..to before it, and the `d` seconds everything after moved. */
interface Made { edits: Edit[]; from: number; to: number; d: number }
const rebuild = (p: ResolvedProject): Edit[] => p.sequences.map((s) => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id }));

/** Each a try: undefined where the place it drew does not allow it. */
const EDITS: Record<string, (next: Next, p: ResolvedProject, s: ResolvedSequence) => Made | undefined> = {
  "a spread": (next, p, s) => {
    if (s.tracks.length < 2) return undefined;
    const [a, b] = playedWordsInSeqTime(s);
    const w = oneOf(next, a), over = b.find((x) => x.startTime < w.endTime && x.endTime > w.startTime);
    if (!over) return undefined;
    const [first, second] = (next() < 0.5 ? s.tracks : [...s.tracks].reverse()).map((t) => t.scene.name!);
    const s0 = Math.max(w.startTime, over.startTime) as SeqT, s1 = Math.min(w.endTime, over.endTime) as SeqT;
    try {
      const { edits, stats: { plan } } = computeSpreadEdits(p, { first, second, s0, s1, labelsDir: "/nonexistent" });
      return { edits, from: Math.min(plan.pFirst, plan.pSecond), to: Math.max(plan.pFirst, plan.pSecond), d: plan.d };
    } catch {
      return undefined; // no anchor for a spread there
    }
  },
  "words put in": (next, p, s) => {
    const t = oneOf(next, s.tracks), at = next() * s.formattedWords.at(-1)!.endTime;
    const src = seqTimeToSourceTime(at as SeqT, t.scene.timeline.superTau.taus);
    if (src === null) return undefined;
    const r = withInsertedWords(recordingWords(t), [{ word: "zqa", start: src, end: src + 0.3 }, { word: "zqb,", start: src + 0.35, end: src + 0.6 }]);
    if (r.refused.length) return undefined;
    return { edits: [setTrackWordsEdit(t, r.words), ...rebuild(p)], from: at, to: at + 0.6, d: 0 };
  },
  "a word replaced by two": (next, p, s) => {
    const i = Math.floor(next() * s.tracks.length), t = s.tracks[i], k = Math.floor(next() * t.formattedWords.length);
    const w = t.formattedWords[k], at = playedWordsInSeqTime(s)[i][k];
    if (!at || at.bare !== w.bare) return undefined;
    const mid = asTrack((w.startTime + w.endTime) / 2), put = { ...w, flags: undefined };
    const words = [{ ...put, bare: "zqa", formatted: "zqa", endTime: mid, trailing: " " }, { ...put, bare: "zqb", formatted: "zqb", startTime: mid }];
    return { edits: [patchRecordingEdit(t, new Map([[recordedWordKey(w), words]])), ...rebuild(p)], from: at.startTime, to: at.endTime, d: 0 };
  },
};

interface Span { from: number; to: number }
const over = (a: Span, b: Span, pad = 0) => a.from < b.to + pad && a.to > b.from - pad;
/** The words of either text the other has not, as spans of the clock after the edit. The words from `to` on
 *  moved by `d`. `spacing`: a word followed by another separator is another word. */
function changed(before: readonly FormattedWord[], after: readonly FormattedWord[], { from, to, d }: Made, spacing: boolean): Span[] {
  const at = (ws: readonly FormattedWord[], by: (w: FormattedWord) => number) => ws.map((w, i) => ({ name: `${w.speaker?.speakerId}|${w.formatted}|${spacing && i < ws.length - 1 ? JSON.stringify(w.trailing) : ""}`, from: w.startTime + by(w), to: w.endTime + by(w) }));
  // between the two places a spread puts its silence, one speaker moved and the other did not: all of that is the span
  const a = at(before, (w) => ((w.startTime + w.endTime) / 2 > to ? d : 0)), b = at(after, () => 0);
  const without = (xs: typeof a, ys: typeof a) => {
    const places = new Map<string, number[]>();
    for (const y of ys) (places.get(y.name) ?? places.set(y.name, []).get(y.name)!).push(y.from);
    return xs.filter((x) => !places.get(x.name)?.some((t) => Math.abs(t - x.from) < 0.003));
  };
  return [...without(a, b), ...without(b, a)].filter((x) => !(d && over(x, { from, to: to + d })));
}

describe.each(EPISODES)("on %s", (name, load) => {
  // 112 is long: a replaced word is tried on the others only
  it.each(Object.keys(EDITS).filter((k) => name !== "112" || k !== "a word replaced by two"))("%s changes the text only there, and where our merge changes its picks", { timeout: 25_000 }, async (kind) => {
    const p = await load(), s = p.sequences.reduce((x, y) => (y.formattedWords.length > x.formattedWords.length ? y : x));
    const ours = rollUpTracks(rollupTracksOf(s));
    const wanted = kind === "a spread" && s.tracks.length < 2 ? 0 : 2;
    let made = 0, furthest = 0;
    for (let seed = 1; made < wanted && seed < 4000; seed++) {
      const edit = EDITS[kind](numbers(seed), p, s);
      if (!edit) continue;
      made++;
      await tick();
      const now = applyEdits(p, edit.edits).sequences.find((x) => x.mediaRef.id === s.mediaRef.id)!;
      const span = { from: edit.from, to: edit.to + edit.d };
      const picks = changed(ours, rollUpTracks(rollupTracksOf(now)), edit, true);
      const text = changed(s.formattedWords, now.formattedWords, edit, true);
      // a run of words over each other is decided as one, so what counts is the run
      const reach = [span, ...picks];
      const away = new Set(text);
      for (const r of reach) for (const x of away) if (over(x, r, PAD)) {
        away.delete(x);
        reach.push(x);
      }
      expect({ seed, away: [...away] }).toEqual({ seed, away: [] });
      // the separator before a new word is another one, however long before it the last word is
      for (const x of changed(s.formattedWords, now.formattedWords, edit, false)) furthest = Math.max(furthest, span.from - x.to, x.from - span.to);
      if (process.env.SHOW) console.log(name, kind, seed, "changed", text.length, "picks", picks.length, "furthest", furthest.toFixed(2), "span", (span.to - span.from).toFixed(1));
    }
    expect(made).toBe(wanted);
    expect(furthest).toBeLessThan(MERGE_REACH);
  });
});
