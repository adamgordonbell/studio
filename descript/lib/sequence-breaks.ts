/**
 * sequence-breaks.ts — the separators of a sequence's STORED text against the ones our roll-up
 * writes (docs/document-format.md "Paragraph breaks"), and resetting them.
 *
 * The stored text is whatever last rolled the sequence up: our roll-up, or the Descript app after
 * a track edit made there (the app's join rule differs from ours on purpose in two cases). The
 * comparison runs on the words both texts have side by side: a gap where the merges picked
 * different words is not a separator question and is left alone.
 *
 * The reset (`setSequenceBreaks`) changes separators only: the stored words, their times and the
 * alignment stay exactly as they are (no re-merge, unlike a rebuild), and composition text citing
 * the sequence gets the same change where it has the stored separator there. It is its own
 * inverse, so `revert` undoes it exactly from the row's stored inverse. Word picks are
 * `setSequenceWords`'s (lib/sequence-words.ts): run that first, then this, and the stored text
 * is our roll-up byte for byte.
 *
 * `adopt-rollup` is the other way: a full rebuild, words and all, under our current roll-up rule,
 * recorded as that rule's version in the commit note (an undo barrier).
 */
import type { ResolvedProject, ResolvedSequence } from "./types.js";
import type { Edit, SequenceBreak } from "./store/types.js";
import type { SeqT } from "./clock-types.js";
import type { SeqRefId } from "./id-types.js";
import { sequenceLabel, sequenceWithTracks } from "./doc-helpers.js";
import { sequenceRollup, rollupTracksOf, ROLLUP_VERSION } from "./resolve-formatted-words.js";
import { storedWordKey } from "./store/sequence-alignment.js";
import { compClipWords } from "./comp-words.js";
import { renderFormattedWords } from "./text/formatted-word.js";
import type { CompWord } from "./text-layer.js";

export type BreakKind = "break added" | "break removed" | "spacing";

/** Why the stored separator is not ours. The first two are the app's join rule where it
 *  differs from ours on purpose (docs/document-format.md "Paragraph breaks"): together they are
 *  the signature of a sequence text the Descript app re-rolled. */
export type BreakCause = "clip change on one track" | "interrupted run" | "other";

export interface BreakChange extends SequenceBreak {
  kind: BreakKind;
  cause: BreakCause;
  /** Sequence time of the word the separator follows. */
  seqStart: SeqT;
}

export const breakKind = (from: string, to: string): BreakKind =>
  to.includes("\n") && !from.includes("\n") ? "break added" : from.includes("\n") && !to.includes("\n") ? "break removed" : "spacing";

/** Words the stored text and our roll-up pick differently: not separators, and not touched by
 *  a reset (a full rebuild re-picks words, and is an undo barrier). `places`: the differing
 *  words grouped where they lie within a second of each other. */
export interface WordPickDiff {
  onlyStored: number;
  onlyOurs: number;
  places: number;
}

/** Where the stored separators differ from ours, on the words both texts have side by side.
 *  `span` (sequence seconds): only separators after a word starting inside it (and word picks
 *  inside it). */
export function sequenceBreakChanges(seq: ResolvedSequence, span?: [SeqT, SeqT]): { changes: BreakChange[]; compared: number; words: WordPickDiff } {
  const stored = seq.formattedWords;
  const none = { changes: [], compared: 0, words: { onlyStored: 0, onlyOurs: 0, places: 0 } };
  if (stored.length < 2 || seq.tracks.length === 0) return none;
  const clips: string[] = [];
  const ours = sequenceRollup(rollupTracksOf(seq), clips);
  const inSpan = (t: number) => !span || (t >= span[0] && t < span[1]);
  const oursAfter = new Map<string, { next: string; trailing: string; clip: string; nextClip: string }>();
  for (let j = 0; j + 1 < ours.length; j++) oursAfter.set(storedWordKey(ours[j]), { next: storedWordKey(ours[j + 1]), trailing: ours[j].trailing, clip: clips[j], nextClip: clips[j + 1] });
  const changes: BreakChange[] = [];
  let compared = 0;
  for (let i = 0; i + 1 < stored.length; i++) {
    const w = stored[i];
    if (!inSpan(w.startTime)) continue;
    const at = storedWordKey(w), next = storedWordKey(stored[i + 1]);
    const o = oursAfter.get(at);
    if (!o || o.next !== next) continue;
    compared++;
    if (o.trailing === w.trailing) continue;
    const track = (c: string) => c.split(":")[0];
    const cause: BreakCause =
      o.clip !== o.nextClip && track(o.clip) === track(o.nextClip) && w.trailing.includes("\n") && !o.trailing.includes("\n") ? "clip change on one track"
        : o.clip === o.nextClip && o.trailing.includes("\n") && !w.trailing.includes("\n") ? "interrupted run"
          : "other";
    changes.push({ at, next, from: w.trailing, to: o.trailing, kind: breakKind(w.trailing, o.trailing), cause, seqStart: w.startTime });
  }
  // word picks
  const sKeys = new Set(stored.map(storedWordKey)), oKeys = new Set(ours.map(storedWordKey));
  const onlyS = stored.filter((x) => inSpan(x.startTime) && !oKeys.has(storedWordKey(x))).map((x) => x.startTime);
  const onlyO = ours.filter((x) => inSpan(x.startTime) && !sKeys.has(storedWordKey(x))).map((x) => x.startTime);
  const times = [...onlyS, ...onlyO].sort((a, b) => a - b);
  const places = times.filter((t, k) => k === 0 || t - times[k - 1] > 1).length;
  return { changes, compared, words: { onlyStored: onlyS.length, onlyOurs: onlyO.length, places } };
}

/** "N breaks at clip changes on one track, …" — the separator differences by cause. */
export function describeBreakCauses(changes: BreakChange[]): { appSigned: number; text: string } {
  const n = (c: BreakCause) => changes.filter((x) => x.cause === c).length;
  const clip = n("clip change on one track"), run = n("interrupted run"), other = n("other");
  const text = [
    clip && `${clip} break${clip === 1 ? "" : "s"} at clip changes on one track`,
    run && `${run} track break${run === 1 ? "" : "s"} dropped where another track's silence interrupts`,
    other && `${other} other separator difference${other === 1 ? "" : "s"}`,
  ].filter(Boolean).join(", ");
  return { appSigned: clip + run, text };
}

export const describeWordPicks = (w: WordPickDiff): string =>
  w.places === 0 ? "no word-pick differences" : `${w.places} word-pick difference${w.places === 1 ? "" : "s"} (${w.onlyStored} word${w.onlyStored === 1 ? "" : "s"} only in the stored text, ${w.onlyOurs} only in ours)`;

/** Composition clips that play this sequence's words, each with its words paired against its
 *  text — only clips whose text is exactly its words rendered, so a separator can be changed in
 *  place without touching anything else. */
function compClips(project: ResolvedProject, seq: ResolvedSequence): { compId: string; taus: { id: string; text: { string: string } }[]; i: number; words: CompWord[] }[] {
  const out: { compId: string; taus: { id: string; text: { string: string } }[]; i: number; words: CompWord[] }[] = [];
  const refWords = seq.formattedWords;
  for (const rc of project.compositions) {
    const taus = rc.composition.timeline.superTau.taus;
    taus.forEach((tau, i) => {
      if (tau.audioSegment?.mediaRefId !== seq.mediaRef.id) return;
      const words = compClipWords({ ...tau, isBlocked: false }, refWords); // a struck clip keeps its text true too
      if (!words || words.length < 2 || renderFormattedWords(words) !== tau.text.string) return;
      out.push({ compId: rc.composition.id, taus, i, words });
    });
  }
  return out;
}

const pairKey = (at: string, next: string) => `${at}→${next}`;

/** Does a composition's own separator at a pair take a forward change from → to? The
 *  composition's text need not match the stored text byte for byte (a clip's text may hold
 *  " \n" where the sequence text holds "\n"), so a break change goes by break-ness. */
const compTakes = (own: string, b: SequenceBreak): boolean =>
  breakKind(b.from, b.to) === "spacing" ? own === b.from : own.includes("\n") === b.from.includes("\n");

/** The separator an edit gives one composition clip at a pair, where the clip has `own` now;
 *  undefined = it stays. */
const compSeparator = (b: SequenceBreak, compId: string, clipId: string, own: string): string | undefined => {
  const to = b.comps ? (b.clips?.[clipId] ?? b.comps[compId]) : compTakes(own, b) ? b.to : undefined;
  return to === own ? undefined : to;
};

/** Apply a setSequenceBreaks edit to the document (in place) and re-resolve. A separator whose
 *  stored value is not `from`, or a pair of words no longer side by side (the text changed
 *  since), refuses the edit, naming the pair; nothing is written. */
export function applySetSequenceBreaks(
  project: ResolvedProject,
  edit: { sequenceMediaRefId: SeqRefId; breaks: SequenceBreak[] },
  resolve: (doc: ResolvedProject["doc"]) => ResolvedProject,
): ResolvedProject {
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) throw new Error(`setSequenceBreaks: sequence ${edit.sequenceMediaRefId} not found`);
  const want = new Map(edit.breaks.map((b) => [pairKey(b.at, b.next), b]));

  // the stored text: one combined transcript clip holding every word, rendered
  const tau = seq.transcript.timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id);
  const stored = seq.formattedWords.map((w) => ({ ...w }));
  if (!tau || renderFormattedWords(stored) !== tau.text.string) {
    throw new Error("setSequenceBreaks: the stored sequence text is not its words rendered (several clips or text outside the words) — not reset");
  }
  // every separator named must be there, holding `from`: one that is not (the words or the
  // text changed since) is refused, by the words, and nothing is written
  const seen = new Set<string>();
  const failed: string[] = [];
  for (let i = 0; i + 1 < stored.length; i++) {
    const k = pairKey(storedWordKey(stored[i]), storedWordKey(stored[i + 1]));
    const b = want.get(k);
    if (!b) continue;
    seen.add(k);
    if (stored[i].trailing === b.from) stored[i].trailing = b.to;
    else failed.push(`after "${stored[i].formatted}" at ${stored[i].startTime.toFixed(3)}s: ${JSON.stringify(stored[i].trailing)}, not ${JSON.stringify(b.from)}`);
  }
  for (const b of edit.breaks) {
    if (!seen.has(pairKey(b.at, b.next))) failed.push(`after ${b.at.split("|")[0]} at ${b.at.split("|")[1]}s: no longer followed by ${b.next.split("|")[0]}`);
  }
  if (failed.length) throw new Error(`setSequenceBreaks: not reset, the stored text changed since: ${failed.join("; ")}`);
  // composition clips first: they pair against the stored words as they were
  for (const c of compClips(project, seq)) {
    let changed = false;
    const words = c.words.map((w) => ({ ...w }));
    for (let i = 0; i + 1 < words.length; i++) {
      const b = want.get(pairKey(storedWordKey(words[i]), storedWordKey(words[i + 1])));
      if (!b) continue;
      const to = compSeparator(b, c.compId, c.taus[c.i].id, words[i].trailing);
      if (to === undefined) continue;
      words[i].trailing = to;
      changed = true;
    }
    if (changed) c.taus[c.i] = { ...c.taus[c.i], text: { ...c.taus[c.i].text, string: renderFormattedWords(words) } };
  }
  tau.text = { ...tau.text, string: renderFormattedWords(stored) };
  return resolve(project.doc);
}

/** The inverse of a setSequenceBreaks edit against the project before it: each separator back,
 *  stored and in every composition the edit changes, to the value it had there (each clip's own,
 *  where the composition plays the words in several clips and they differ). */
export function invertSetSequenceBreaks(project: ResolvedProject, edit: { sequenceMediaRefId: SeqRefId; breaks: SequenceBreak[] }): SequenceBreak[] {
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) return [];
  const want = new Map(edit.breaks.map((b) => [pairKey(b.at, b.next), b]));
  // pair → composition → its clips there: the separator each has, and whether the edit changes it
  const was = new Map<string, Map<string, { clip: string; own: string; changed: boolean }[]>>();
  for (const c of compClips(project, seq)) {
    for (let i = 0; i + 1 < c.words.length; i++) {
      const k = pairKey(storedWordKey(c.words[i]), storedWordKey(c.words[i + 1]));
      const b = want.get(k);
      if (!b) continue;
      const own = c.words[i].trailing;
      const comps = was.get(k) ?? was.set(k, new Map()).get(k)!;
      const clip = c.taus[c.i].id;
      (comps.get(c.compId) ?? comps.set(c.compId, []).get(c.compId)!).push({ clip, own, changed: compSeparator(b, c.compId, clip, own) !== undefined });
    }
  }
  const stored = new Map<string, string>();
  for (let i = 0; i + 1 < seq.formattedWords.length; i++) stored.set(pairKey(storedWordKey(seq.formattedWords[i]), storedWordKey(seq.formattedWords[i + 1])), seq.formattedWords[i].trailing);
  return edit.breaks
    .filter((b) => stored.get(pairKey(b.at, b.next)) === b.from)
    .map((b) => {
      const comps: Record<string, string> = {}, clips: Record<string, string> = {};
      for (const [compId, at] of was.get(pairKey(b.at, b.next)) ?? []) {
        const changed = at.find((x) => x.changed);
        if (!changed) continue;
        comps[compId] = changed.own;
        if (at.some((x) => x.own !== changed.own)) for (const x of at) clips[x.clip] = x.own;
      }
      return { at: b.at, next: b.next, from: b.to, to: b.from, comps, ...(Object.keys(clips).length > 0 ? { clips } : {}) };
    });
}

export interface ResetBreaksStats {
  sequence: string;
  /** Separators compared (words both texts have side by side, inside the range). */
  compared: number;
  byKind: Partial<Record<BreakKind, number>>;
  changed: number;
  /** The differences by cause, in words (describeBreakCauses). */
  causes: string;
  /** Word picks that differ from ours: reported, never touched by the reset. */
  words: WordPickDiff;
  range?: [SeqT, SeqT];
}

/** The `reset-sequence-breaks` batch: the stored separators that differ from ours, set to ours.
 *  One sequence (by name, else the first with tracks), whole or `range` (sequence seconds). */
export function computeResetBreakEdits(
  project: ResolvedProject,
  opts: { sequenceName?: string; range?: [SeqT, SeqT] } = {},
): { edits: Extract<Edit, { type: "setSequenceBreaks" }>[]; stats: ResetBreaksStats } {
  const seq = sequenceWithTracks(project, opts.sequenceName);
  const { changes, compared, words } = sequenceBreakChanges(seq, opts.range);
  const byKind: Partial<Record<BreakKind, number>> = {};
  for (const c of changes) byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
  const stats: ResetBreaksStats = { sequence: sequenceLabel(seq), compared, byKind, changed: changes.length, causes: describeBreakCauses(changes).text, words, range: opts.range };
  if (changes.length === 0) return { edits: [], stats };
  const breaks = changes.map(({ at, next, from, to }) => ({ at, next, from, to }));
  return { edits: [{ type: "setSequenceBreaks", sequenceMediaRefId: seq.mediaRef.id, breaks }], stats };
}

export interface AdoptRollupStats {
  sequence: string;
  /** the rule the rebuild writes (ROLLUP_VERSION) */
  version: number;
  /** what the stored text differs from it by, before: word picks and separators */
  words: WordPickDiff;
  separators: number;
}

/** The `adopt-rollup` batch: a full rebuild of one sequence's text under our current roll-up
 *  rule (lib/resolve-formatted-words.ts ROLLUP_VERSION). Words, times and separators all become
 *  ours; compositions citing the sequence follow (a full rebuild's cascade). Its commit note
 *  (`rollup-<version>`) is what records the version (lib/episode/rollup-version.ts). */
export function computeAdoptRollupEdits(
  project: ResolvedProject,
  opts: { sequenceName?: string } = {},
): { edits: Extract<Edit, { type: "rebuildSequenceAlignment" }>[]; stats: AdoptRollupStats } {
  const seq = sequenceWithTracks(project, opts.sequenceName);
  const { changes, words } = sequenceBreakChanges(seq);
  return {
    edits: [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id, full: true }],
    stats: { sequence: sequenceLabel(seq), version: ROLLUP_VERSION, words, separators: changes.length },
  };
}
