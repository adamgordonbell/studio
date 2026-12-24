/**
 * stored-around.ts — what a change to a track must keep of the sequence around it, so its undo
 * puts the stored entries and texts back exactly, where a merge would write its own.
 *
 *   in      the document and sequence before the silence; at the undo, the merged words
 *   out     a `StoredAround` record; at the undo, the recorded entries and texts written back
 *           where the words under them are the recorded ones again
 *   owns    the fingerprint that decides it
 *   not     how words are merged, or the spacing after a word (`storedTrailingFor`)
 */
import { storeWords } from "../doc-helpers.js";
import { refAsSeq, type SeqT } from "../clock-types.js";
import { holdsRecordedText } from "../coordinate-clock.js";
import type { SeqWord } from "../text-layer.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import type { AlignmentWord, DescriptDocument, ResolvedProject, ResolvedSequence } from "../types.js";
import { entriesSpan, putBackEntries, type AlignmentSourceEntry } from "./alignment-source.js";
import { anchorsOnWords } from "./anchors.js";
import { clipsCiting, pairsWith, setClipText } from "./clip-text.js";
import type { StoredAround } from "./types.js";

/** A fingerprint of the alignment words whose middle lies in [from, to): count and a 53-bit
 *  hash of each word, its times, speaker and flags. StoredAround.words. */
export function sequenceWordsPrint(words: readonly AlignmentWord[], from: SeqT, to: SeqT): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57, n = 0;
  for (const w of words) {
    const m = (w.startTime + w.endTime) / 2;
    if (m < from || m >= to) continue;
    n++;
    const str = `${w.word}|${w.startTime}|${w.endTime}|${w.speaker?.speakerId ?? ""}|${w.attrs ?? ""}|${w.tag ? JSON.stringify(w.tag) : ""}|${JSON.stringify(w.extra) ?? ""};`;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${n}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

/**
 * What a change to a track must record for its undo to put the sequence back exactly
 * (StoredAround): the stored alignmentSource entries `over` the clips it changes (a silence
 * re-owns its clip's later words, so all of the clip's runs can change), a fingerprint of the
 * stored words they cover, the text of each clip of a composition or a layer citing the
 * sequence `where` the words come or go, and what stands on the ones that go (by where they
 * `start`). Undefined when the sequence has no alignmentSource and no such clip.
 */
export function storedAroundFor(project: ResolvedProject, seq: ResolvedSequence, over: [SeqT, SeqT], where: [SeqT, SeqT], starts: readonly SeqT[]): StoredAround | undefined {
  const meta = seq.mediaRef.voiceover?.metadata;
  const stored = (meta?.alignmentSource ?? []) as AlignmentSourceEntry[];
  // with the entry before and the one after: two meet halfway between two words, so other words here move their ends
  const at = stored.flatMap((e, i) => (e.offset < over[1] && e.offset + e.duration > over[0] ? [i] : []));
  const source = at.length === 0 ? [] : stored.slice(Math.max(at[0] - 1, 0), at[at.length - 1] + 2).map((e) => ({ offset: e.offset, duration: e.duration, sceneId: e.sceneId, tauId: e.tauId }));
  const words = source.length ? sequenceWordsPrint(meta?.alignment ?? [], ...entriesSpan(source)) : "";
  const comps: StoredAround["comps"] = [];
  for (const { tau: t } of clipsCiting(project.doc, (id) => id === seq.mediaRef.id)) {
    const a = t.audioSegment;
    if (t.text?.string !== undefined && holdsRecordedText(t) && a.offset < where[1] && a.offset + a.duration > where[0]) comps.push({ tauId: t.id, offset: a.offset, duration: a.duration, text: t.text.string });
  }
  if (source.length === 0 && comps.length === 0) return undefined;
  const anchors = anchorsOnWords(project, seq.mediaRef.id, starts);
  return { source, words, comps, ...(anchors.length > 0 ? { anchors } : {}) };
}

/**
 * Put back what a silence's lane recorded around it (StoredAround), where the undo's merge gave
 * back the same words: the alignmentSource entries over the recorded window, and each recorded
 * composition clip's text where the clip spans the same stretch and the text pairs with the
 * words there. Records are applied in order, so a later one (an older row's) wins.
 */
export function restoreStoredAround(doc: DescriptDocument, seq: ResolvedSequence, merged: SeqWord[], records: StoredAround[] | undefined): void {
  const metadata = seq.mediaRef.voiceover?.metadata;
  if (!records?.length || !metadata) return;
  for (const rec of records) {
    const now = metadata.alignmentSource as AlignmentSourceEntry[] | undefined;
    if (rec.source.length > 0 && now?.length) {
      if (sequenceWordsPrint(metadata.alignment ?? [], ...entriesSpan(rec.source)) === rec.words) {
        storeWords(metadata, { alignmentSource: putBackEntries(now, rec.source) });
      }
    }
    for (const c of rec.comps) {
      for (const { tau, taus, index } of clipsCiting(doc, (id) => id === seq.mediaRef.id)) {
        const seg = tau.audioSegment;
        if (tau.id !== c.tauId || seg.offset !== c.offset || seg.duration !== c.duration) continue;
        if (tau.text.string === c.text || !pairsWith(c.text, sliceFormattedWords(merged, refAsSeq(seg.offset), seg.duration))) continue;
        setClipText(taus, index, c.text);
      }
    }
  }
}
