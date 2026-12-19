/**
 * sequence-words.ts — the words of a sequence's STORED text against the ones our roll-up picks,
 * and resetting them (docs/document-format.md "Paragraph breaks").
 *
 * Where the stored text was rolled up by the Descript app, its merge picked some words
 * differently from ours (a filler both tracks heard, a word of a cross-talk). A full rebuild
 * re-picks every word and rewrites the whole sequence and every composition clip citing it:
 * an undo barrier. The word reset (`setSequenceWords`) changes only the stretches where the
 * picks differ: those words (with their alignment entries, flags included), the alignmentSource
 * runs around them, and the composition clips over them. Separators between words both texts
 * keep are left to `setSequenceBreaks`; run after it, the stored text is our roll-up byte for
 * byte.
 *
 * Times: our roll-up's word clock is rounded to the microsecond (ROLLUP_VERSION 2); a stored word
 * may carry the track's own float time. Words are compared to the microsecond, and a word equal
 * but for that residue is kept as stored, never rewritten. A kept word the resolve's end-time
 * clamp would trim beside one of ours joins the stretch (settledStretches), so nothing changes
 * that the edit does not hold.
 *
 * The edit holds each change as from → to, so it is its own inverse (swap them): a stretch, a
 * composition clip or the alignmentSource block whose current value is not `from` is refused,
 * naming the words, and nothing is written.
 */
import type { AlignmentWord, FormattedWord, ResolvedProject, ResolvedSequence } from "./types.js";
import type { Edit, SequenceWordStretch, StoredSequenceWord } from "./store/types.js";
import type { SeqRefId } from "./id-types.js";
import { invalidateAlignment, sequenceLabel } from "./doc-helpers.js";
import { appRollupForSequence } from "./resolve-formatted-words.js";
import { buildAlignmentSource, spliceAlignmentSource, storedWordKey, type AlignmentSourceEntry } from "./store/sequence-alignment.js";
import { renderFormattedWords } from "./text/formatted-word.js";
import { sliceFormattedWords, wordsToAlignment } from "./text/resolve-formatted-words.js";

type SetSequenceWords = Extract<Edit, { type: "setSequenceWords" }>;

/** The stored words of a sequence, each with the alignment entry it pairs with (by index), or
 *  why they cannot be changed in place. */
function storedWords(seq: ResolvedSequence): { words: FormattedWord[]; alignment: AlignmentWord[] } | { reason: string } {
  const tau = seq.transcript.timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id);
  const words = seq.formattedWords;
  const alignment = seq.mediaRef.voiceover?.metadata?.alignment ?? [];
  if (!tau || renderFormattedWords(words) !== tau.text.string) return { reason: "the stored sequence text is not its words rendered (several clips or text outside the words)" };
  if (alignment.length !== words.length || words.some((w, i) => storedWordKey(w) !== storedWordKey({ bare: alignment[i].word, startTime: alignment[i].startTime, endTime: alignment[i].endTime }))) {
    return { reason: "the stored sequence text does not pair one to one with its alignment" };
  }
  return { words, alignment };
}

/** A deep copy that works on an immer draft too (structuredClone refuses a Proxy) and keeps key order. */
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const entry = (w: FormattedWord, a: AlignmentWord): StoredSequenceWord => ({ align: copy(a), formatted: w.formatted, trailing: w.trailing });
const sameEntry = (a: StoredSequenceWord, b: StoredSequenceWord) => a.formatted === b.formatted && a.trailing === b.trailing && JSON.stringify(a.align) === JSON.stringify(b.align);
const said = (ws: readonly StoredSequenceWord[]) => (ws.length ? `"${ws.map((w) => w.formatted).join(" ")}"` : "nothing");

/** An alignment entry with its times rounded to the microsecond (key order kept). */
const atMicros = (a: AlignmentWord): AlignmentWord => ({ ...a, startTime: Math.round(a.startTime * 1e6) / 1e6, endTime: Math.round(a.endTime * 1e6) / 1e6 });
/** JSON with keys sorted: the app and a rebuild write an entry's keys in different orders. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/** The stretches where the stored words differ from ours: runs between words both have alike
 *  (same word, times, formatting, speaker and flags). A word both have by bare word and times
 *  but not alike (its flags, case or speaker) is a stretch of its own. Throws when the two
 *  orders disagree on a common word (not one sequence of picks). */
export function sequenceWordStretches(storedW: readonly FormattedWord[], storedA: readonly AlignmentWord[], ours: readonly FormattedWord[], oursA: readonly AlignmentWord[], span?: [number, number], force?: ReadonlySet<string>): SequenceWordStretch[] {
  // Times to the microsecond: the roll-up's word clock is rounded to it (ROLLUP_VERSION 2), while
  // a stored word can carry the track's own float time (221.62099999999998 for 221.621). A word
  // equal but for that residue is kept as stored, not rewritten.
  const alike = (i: number, j: number) => !force?.has(storedWordKey(storedW[i])) && storedW[i].formatted === ours[j].formatted && canon(atMicros(storedA[i])) === canon(atMicros(oursA[j]));
  const sk = new Set(storedW.map(storedWordKey)), ok = new Set(ours.map(storedWordKey));
  const out: (SequenceWordStretch & { t0: number })[] = [];
  let cur: (SequenceWordStretch & { t0: number }) | undefined;
  let last: string | undefined;
  const open = (t: number) => (cur ??= { ...(last !== undefined ? { after: last } : {}), from: [], to: [], t0: t });
  const close = (next?: string) => {
    if (!cur) return;
    if (next !== undefined) cur.before = next;
    out.push(cur);
    cur = undefined;
  };
  let i = 0, j = 0;
  while (i < storedW.length || j < ours.length) {
    const s = storedW[i], o = ours[j];
    if (s && !ok.has(storedWordKey(s))) { open(s.startTime).from.push(entry(s, storedA[i])); i++; continue; }
    if (o && !sk.has(storedWordKey(o))) { open(o.startTime).to.push(entry(o, oursA[j])); j++; continue; }
    if (!s || !o || storedWordKey(s) !== storedWordKey(o)) throw new Error(`the stored words and ours are not in the same order near ${s ? `"${s.formatted}" at ${s.startTime.toFixed(2)}s` : "the end"}`);
    if (!alike(i, j)) {
      const c = open(s.startTime);
      c.from.push(entry(s, storedA[i]));
      c.to.push(entry(o, oursA[j]));
    } else {
      close(storedWordKey(s));
      last = storedWordKey(s);
    }
    i++; j++;
  }
  close();
  // the trailing of a stretch's last word is the separator to the next kept word: a word reset
  // takes ours for the words it writes, and setSequenceBreaks owns the separators of kept words
  return out.filter((st) => !span || (st.t0 >= span[0] && st.t0 < span[1])).map(({ t0: _t0, ...st }) => st);
}

/** The alignment as resolveProject leaves it (doc-helpers clampAlignmentEndTimes): no word longer
 *  than 2 s, none ending after the next one starts. */
function clamped(alignment: readonly AlignmentWord[]): AlignmentWord[] {
  const out = alignment.map((a) => ({ ...a }));
  for (let i = 0; i < out.length; i++) {
    if (out[i].endTime - out[i].startTime > 2) out[i].endTime = out[i].startTime + 2;
    if (i + 1 < out.length && out[i].endTime > out[i + 1].startTime) out[i].endTime = out[i + 1].startTime;
  }
  return out;
}

/**
 * The stretches, settled against the clamp every resolve applies (a word may not end after the
 * next one starts). Our words run on a microsecond clock and a stored word on the track's own
 * floats, so a stored word kept beside one of ours can end 5e-13 s after it starts: left so, the
 * resolve would trim the kept word, which no row records, and the undo could not give it back.
 * Such a kept word joins the stretch beside it (written as ours, which ends where ours start); a
 * word of ours the clamp would trim is written already trimmed. Repeated until nothing moves.
 */
function settledStretches(storedW: readonly FormattedWord[], storedA: readonly AlignmentWord[], ours: readonly FormattedWord[], oursA: readonly AlignmentWord[], span?: [number, number]): SequenceWordStretch[] {
  const force = new Set<string>();
  const storedJson = new Map(storedW.map((w, i) => [storedWordKey(w), JSON.stringify(storedA[i])]));
  for (;;) {
    const stretches = sequenceWordStretches(storedW, storedA, ours, oursA, span, force);
    const next = applyStretches([...storedW], [...storedA], stretches);
    const after = clamped(next.alignment);
    const toByKey = new Map(stretches.flatMap((st) => st.to.map((e) => [storedWordKey({ bare: e.align.word, startTime: e.align.startTime, endTime: e.align.endTime }), e] as const)));
    let grew = false;
    after.forEach((a, i) => {
      if (a.endTime === next.alignment[i].endTime) return;
      const key = storedWordKey(next.words[i]);
      const mine = toByKey.get(key);
      if (mine && JSON.stringify(next.alignment[i]) !== storedJson.get(key)) mine.align = { ...mine.align, endTime: a.endTime };
      else if (!force.has(key)) { force.add(key); grew = true; }
    });
    if (!grew) return stretches;
  }
}

/** Apply each stretch to copies of the stored words and alignment; the failures, by words. */
function applyStretches(words: FormattedWord[], alignment: AlignmentWord[], stretches: SequenceWordStretch[]): { words: FormattedWord[]; alignment: AlignmentWord[]; failed: string[] } {
  const index = new Map<string, number>();
  words.forEach((w, i) => { if (!index.has(storedWordKey(w))) index.set(storedWordKey(w), i); });
  const failed: string[] = [];
  const at: { k: number; st: SequenceWordStretch }[] = [];
  for (const st of stretches) {
    const k = st.after === undefined ? 0 : (index.get(st.after) ?? -2) + 1;
    const here = k >= 0 ? words.slice(k, k + st.from.length).map((w, n) => entry(w, alignment[k + n])) : [];
    const next = k >= 0 ? words[k + st.from.length] : undefined;
    const ok = k >= 0 && here.length === st.from.length && here.every((w, n) => sameEntry(w, st.from[n])) && (st.before === undefined ? next === undefined : next !== undefined && storedWordKey(next) === st.before);
    if (!ok) {
      const where = st.after === undefined ? "at the start" : `after ${st.after.split("|")[0]} at ${st.after.split("|")[1]}s`;
      failed.push(`${where}: expected ${said(st.from)}${k >= 0 ? `, found ${said(here)}` : " (that word is gone)"}`);
      continue;
    }
    at.push({ k, st });
  }
  const outW = words.map((w) => ({ ...w })), outA = alignment.map((a) => a);
  for (const { k, st } of at.sort((a, b) => b.k - a.k)) {
    outW.splice(k, st.from.length, ...st.to.map((e) => ({
      bare: e.align.word, formatted: e.formatted, startTime: e.align.startTime, endTime: e.align.endTime, trailing: e.trailing,
      ...(e.align.speaker ? { speaker: e.align.speaker } : {}),
    })));
    outA.splice(k, st.from.length, ...st.to.map((e) => copy(e.align)));
  }
  return { words: outW, alignment: outA, failed };
}

/** The `reset-sequence-words` batch: the stretches where the stored words differ from ours, set
 *  to ours, with the composition clips over them and the alignmentSource runs around them. One
 *  sequence (by name, else the first with tracks), whole or `range` (sequence seconds: the
 *  stretches starting inside it). */
export function computeResetWordEdits(
  project: ResolvedProject,
  opts: { sequenceName?: string; range?: [number, number] } = {},
): { edits: SetSequenceWords[]; stats: ResetWordsStats } {
  const withTracks = project.sequences.filter((s) => s.tracks.length > 0);
  const q = opts.sequenceName?.toLowerCase();
  const seq = q ? (withTracks.find((s) => sequenceLabel(s).toLowerCase() === q) ?? withTracks.find((s) => sequenceLabel(s).toLowerCase().includes(q))) : withTracks[0];
  if (!seq) throw new Error(q ? `no sequence with tracks matching "${opts.sequenceName}"` : "no sequence with tracks");
  const stored = storedWords(seq);
  if ("reason" in stored) throw new Error(`reset-sequence-words: ${stored.reason} — not reset`);
  const ours = appRollupForSequence(seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies })));
  const stretches = settledStretches(stored.words, stored.alignment, ours, wordsToAlignment(ours), opts.range);
  const stats: ResetWordsStats = {
    sequence: sequenceLabel(seq),
    stretches: stretches.length,
    onlyStored: stretches.reduce((n, s) => n + s.from.length, 0),
    onlyOurs: stretches.reduce((n, s) => n + s.to.length, 0),
    comps: 0,
    range: opts.range,
  };
  if (stretches.length === 0) return { edits: [], stats };
  const next = applyStretches(stored.words, stored.alignment, stretches);
  // the alignmentSource runs around the changed words, as a rebuild would write them
  const meta = seq.mediaRef.voiceover?.metadata;
  const prevSource = (meta?.alignmentSource ?? []) as AlignmentSourceEntry[];
  const nextSource = spliceAlignmentSource(seq, prevSource, stored.alignment, next.alignment, buildAlignmentSource(seq, next.alignment));
  // composition clips over a stretch (both, when a clip edge is inside one): re-rendered from the new words
  const spans = stretches.map((st) => {
    const ts = [...st.from, ...st.to].map((e) => e.align);
    return [Math.min(...ts.map((a) => a.startTime)), Math.max(...ts.map((a) => a.endTime))] as [number, number];
  });
  const comps: NonNullable<SetSequenceWords["comps"]> = [];
  for (const rc of project.compositions) {
    for (const tau of rc.composition.timeline.superTau.taus) {
      const a = tau.audioSegment;
      if (!a || a.mediaRefId !== seq.mediaRef.id || tau.isScriptClip) continue;
      if (!spans.some(([t0, t1]) => a.offset < t1 && a.offset + a.duration > t0)) continue;
      const sliced = sliceFormattedWords(next.words, a.offset, a.duration);
      const trailing = tau.text.string.match(/(\s*)$/)?.[1] || " ";
      // a clip left with no words keeps a blank text as it was (" " or "\n"), else gets "\n"
      const to = sliced.length > 0 ? renderFormattedWords(sliced).trimEnd() + trailing : tau.text.string.trim() === "" ? tau.text.string : "\n";
      if (to !== tau.text.string) comps.push({ tauId: tau.id, from: tau.text.string, to });
    }
  }
  stats.comps = comps.length;
  const edit: SetSequenceWords = { type: "setSequenceWords", sequenceMediaRefId: seq.mediaRef.id as SeqRefId, stretches };
  const block = changedBlock(prevSource, nextSource);
  if (block) edit.source = block;
  if (comps.length) edit.comps = comps;
  return { edits: [edit], stats };
}

/** The one contiguous block where two alignmentSource lists differ, or undefined when equal. */
function changedBlock(a: AlignmentSourceEntry[], b: AlignmentSourceEntry[]): { from: AlignmentSourceEntry[]; to: AlignmentSourceEntry[] } | undefined {
  const eq = (x: AlignmentSourceEntry, y: AlignmentSourceEntry) => JSON.stringify(x) === JSON.stringify(y);
  let p = 0;
  while (p < a.length && p < b.length && eq(a[p], b[p])) p++;
  if (p === a.length && p === b.length) return undefined;
  let s = 0;
  while (s < a.length - p && s < b.length - p && eq(a[a.length - 1 - s], b[b.length - 1 - s])) s++;
  return { from: a.slice(p, a.length - s), to: b.slice(p, b.length - s) };
}

export interface ResetWordsStats {
  sequence: string;
  stretches: number;
  /** Words only in the stored text, and only in ours, inside the stretches. */
  onlyStored: number;
  onlyOurs: number;
  /** Composition clips re-rendered. */
  comps: number;
  range?: [number, number];
}

/** The inverse of a setSequenceWords edit: every change swapped. */
export function invertSetSequenceWords(edit: SetSequenceWords): SetSequenceWords {
  return {
    type: "setSequenceWords",
    sequenceMediaRefId: edit.sequenceMediaRefId,
    stretches: edit.stretches.map((st) => {
      // the anchors are kept words: the same either way
      return { ...(st.after !== undefined ? { after: st.after } : {}), ...(st.before !== undefined ? { before: st.before } : {}), from: st.to, to: st.from };
    }),
    ...(edit.source ? { source: { from: edit.source.to, to: edit.source.from } } : {}),
    ...(edit.comps ? { comps: edit.comps.map((c) => ({ tauId: c.tauId, from: c.to, to: c.from })) } : {}),
  };
}

/** Apply a setSequenceWords edit to the document (in place) and re-resolve. Every stretch,
 *  composition clip and the alignmentSource block must hold its `from`; otherwise nothing is
 *  written and the edit throws, naming what changed since. */
export function applySetSequenceWords(
  project: ResolvedProject,
  edit: SetSequenceWords,
  resolve: (doc: ResolvedProject["doc"]) => ResolvedProject,
): ResolvedProject {
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) throw new Error(`setSequenceWords: sequence ${edit.sequenceMediaRefId} not found`);
  const stored = storedWords(seq);
  if ("reason" in stored) throw new Error(`setSequenceWords: ${stored.reason} — not reset`);
  const next = applyStretches(stored.words, stored.alignment, edit.stretches);
  const failed = [...next.failed];
  // composition clips
  const comps: { taus: { text: { string: string } }[]; i: number; to: string }[] = [];
  for (const c of edit.comps ?? []) {
    let found = false;
    for (const rc of project.compositions) {
      const taus = rc.composition.timeline.superTau.taus;
      const i = taus.findIndex((t) => t.id === c.tauId);
      if (i < 0) continue;
      found = true;
      if (taus[i].text.string !== c.from) failed.push(`composition clip ${c.tauId}: its text changed since`);
      else comps.push({ taus, i, to: c.to });
    }
    if (!found) failed.push(`composition clip ${c.tauId}: gone`);
  }
  // the alignmentSource block
  const meta = seq.mediaRef.voiceover!.metadata!;
  const source = (meta.alignmentSource ?? []) as AlignmentSourceEntry[];
  let sourceAt = -1;
  if (edit.source) {
    const { from, to } = edit.source;
    const start = from.length ? from[0].offset : to[0]?.offset;
    sourceAt = source.findIndex((e) => e.offset === start);
    if (sourceAt < 0 || from.some((e, n) => JSON.stringify(source[sourceAt + n]) !== JSON.stringify(e))) failed.push("the alignmentSource runs around the words changed since");
  }
  if (failed.length) throw new Error(`setSequenceWords: not reset, the stored text changed since: ${failed.join("; ")}`);

  const tau = seq.transcript.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id)!;
  tau.text = { ...tau.text, string: renderFormattedWords(next.words) };
  meta.alignment = next.alignment;
  if (edit.source) {
    const out = [...source];
    out.splice(sourceAt, edit.source.from.length, ...copy(edit.source.to));
    meta.alignmentSource = out;
  }
  for (const c of comps) c.taus[c.i] = { ...c.taus[c.i], text: { ...c.taus[c.i].text, string: c.to } };
  invalidateAlignment(project.doc);
  return resolve(project.doc);
}
