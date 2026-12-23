/**
 * ui-edit-slice.ts — the ui-edit episode with most of its words taken out, for the default-tier
 * tests whose claims do not depend on an episode's length.
 *
 * Nearly all of those tests' time goes by the word: resolving, rolling up, cloning and comparing
 * 27,800 of them. The slice keeps about a tenth. The clips stay as they are, every one, with their
 * times, and so do the two compositions: only words go, from the recordings' alignments and from
 * the text of the clips that play them. So offsets, spans and the fixture's audio all still hold.
 *
 * What stays: the stretch around what the compositions play (they are all inside it), a minute of
 * roughly every quarter of an hour, and the last minute of talk. So the long clips still have
 * words, with their speaker changes, overlaps, silenced words, and stored text that differs from
 * our roll-up.
 *
 * `ui-edit-slice.test.ts` holds it to that. Which tests use it: `SLICED_TESTS` in scripts/test-tiers.ts;
 * under RUN_EXACT the same files run on the whole episode (`tierDoc`), or on both (`EPISODES`).
 */
import { it } from "vitest";
import { asTrackTau } from "../lib/coordinate-clock.js";
import type { SeqT } from "../lib/clock-types.js";
import { formattedWordsForTrack, sequenceWordsFromStored } from "../lib/resolve-formatted-words.js";
import { renderFormattedWords, type FormattedWord } from "../lib/text/formatted-word.js";
import type { RawWord } from "../lib/text-layer.js";
import { resolveProject, storeWords } from "../lib/doc-helpers.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { rolledUp, storedBreaks, uiEdit } from "./exact-fixtures.js";
import { kept, project } from "./shared-docs.js";
import { fullRebuild, scenario } from "./stored-breaks-fixture.js";
import type { AlignmentWord, DescriptDocument, ResolvedProject, Tau } from "../lib/types.js";

/** Kept stretches, in seconds on the recordings' clock (the tracks hold their time, so it is the
 *  sequence's too). */
const WANTED: [number, number][] = [
  [0, 60],
  [980, 1040], // a silence laid over words of don's
  ...[1800, 2700, 3600, 4500].map((t): [number, number] => [t, t + 60]),
  [5600, 5900], // everything the compositions play, and silences laid over words of adam's
  ...[6300, 7200, 8100].map((t): [number, number] => [t, t + 60]),
  [9300, Infinity], // to the end, so the texts end as they did
];
/** No kept stretch starts or ends within this of a word, on either track or the sequence. */
const EDGE_ROOM = 0.05;

/** `WANTED`, each edge moved on to the next pause of every speaker, so no word is cut by one. */
export function keptStretches(doc: DescriptDocument, wanted = WANTED): [number, number][] {
  const words = doc.mediaLibrary.mediaRefs
    .flatMap((r) => r.voiceover?.metadata?.alignment ?? [])
    .map((w): [number, number] => [w.startTime - EDGE_ROOM, w.endTime + EDGE_ROOM])
    .sort((a, b) => a[0] - b[0]);
  const settle = (t: number): number => {
    for (const [s, e] of words) if (s <= t && t < e) t = e;
    return t;
  };
  return wanted.map(([a, b]): [number, number] => [a === 0 ? 0 : settle(a), settle(b)]);
}

/** `input` with only the words of the kept stretches. Pure: the input is not changed. Where two
 *  stretches meet at a speaker change the sequence text has no break; `sliceRolledUp` has them. */
export function sliceOf(input: DescriptDocument, wanted = WANTED): DescriptDocument {
  const kept = keptStretches(input, wanted);
  const keep = (w: { startTime: number }): boolean => kept.some(([a, b]) => w.startTime >= a && w.startTime < b);
  const doc = structuredClone(input);
  const alignments = new Map(doc.mediaLibrary.mediaRefs.map((r) => [r.id as string, r.voiceover?.metadata?.alignment ?? []]));
  const sequences = new Set(doc.mediaLibrary.mediaRefs.filter((r) => r.audio?.trackSceneIds).map((r) => r.id as string));
  for (const holder of [...(doc.sequenceScenes ?? []), ...doc.transcripts]) {
    for (const tau of holder.timeline.superTau.taus) {
      const ref = tau.audioSegment?.mediaRefId;
      if (!ref) continue;
      const alignment = alignments.get(ref)! as RawWord[];
      const words: FormattedWord[] = sequences.has(ref) ? sequenceWordsFromStored([tau as Tau<SeqT>], (alignments.get(ref) ?? []) as AlignmentWord<SeqT>[]) : formattedWordsForTrack([asTrackTau(tau)], alignment);
      const last = words[words.length - 1];
      const text = renderFormattedWords(words.filter(keep));
      // the clip's own ending, which the resolved words do not carry; a clip left with no words holds a space
      const end = last && keep(last) ? tau.text.string.slice(tau.text.string.lastIndexOf(last.formatted) + last.formatted.length) : "";
      tau.text.string = (end ? text.slice(0, text.length - last.trailing.length) + end : text) || " ";
    }
  }
  for (const r of doc.mediaLibrary.mediaRefs) {
    const m = r.voiceover?.metadata;
    if (m?.alignment) storeWords(m, { alignment: m.alignment.filter(keep) });
  }
  return doc;
}

/** Do the sliced files run on whole episodes (the exact tier)? */
export const WHOLE = !!process.env.RUN_EXACT;

/** The ui-edit document: a slice by default, the whole episode under RUN_EXACT. A new copy each
 *  time, as `loadDoc`. */
export const tierDoc = (): DescriptDocument => (WHOLE ? loadDoc() : sliceOf(loadDoc()));

/** The slice, resolved, once per worker (read-only, like everything from exact-fixtures.ts), in every
 *  tier: for cases about one clip or one op, which the exact tier runs again only for its check
 *  that the app accepts each edit. */
export const sliceEdit = (): ResolvedProject => kept("slice", () => resolveProject(sliceOf(loadDoc())), project);
/** … as the roll-up reads it (exact-fixtures' `rolledUp`). */
export const sliceRolledUp = (): ResolvedProject => kept("slice:rolled-up", () => fullRebuild(sliceEdit()), project);
/** … with a stored text that lacks a track's break (exact-fixtures' `storedBreaks`). */
export const sliceStoredBreaks = (): ReturnType<typeof scenario> => kept("slice:stored-breaks", () => scenario(sliceEdit()), (s) => project(s.p0));

/** `tierDoc` resolved, once per worker. */
export const tierEdit = (): ResolvedProject => (WHOLE ? uiEdit() : sliceEdit());
export const tierRolledUp = (): ResolvedProject => (WHOLE ? rolledUp() : sliceRolledUp());
export const tierStoredBreaks = (): ReturnType<typeof scenario> => (WHOLE ? storedBreaks() : sliceStoredBreaks());

/**
 * For a file whose cases are mostly about one clip or one op: `describe.each(EPISODES)("… on %s", (_, on) => …)` runs
 * every case on the slice and, in the exact tier, on the whole episode too, all but those that are
 * `on.sliceOnly`, whose claim an episode's length adds nothing to.
 * A sweep takes fewer turns when `on.whole`.
 */
interface Episode { whole: boolean; sliceOnly: typeof it; edit: () => ResolvedProject; rolledUp: () => ResolvedProject; storedBreaks: () => ReturnType<typeof scenario>; freshDoc: () => DescriptDocument }
export const EPISODES: [string, Episode][] = [
  ["the slice", { whole: false, sliceOnly: it, edit: sliceEdit, rolledUp: sliceRolledUp, storedBreaks: sliceStoredBreaks, freshDoc: () => structuredClone(sliceEdit().doc) }],
  ...(WHOLE ? [["the whole episode", { whole: true, sliceOnly: it.skip as typeof it, edit: uiEdit, rolledUp, storedBreaks, freshDoc: loadDoc }] as [string, Episode]] : []),
];
