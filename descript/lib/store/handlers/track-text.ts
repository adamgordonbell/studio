/**
 * track-text.ts — the edits on the words of one recording: its word list, the spacing after a
 * word, the text of a transcript's clip.
 *
 *   in      a recording and its words
 *   out     its alignment, and the text of every clip that plays it on any timeline
 *   owns    the app's marks on a word, kept where the word stayed as it was
 *   not     the sequence's words, which a rebuild after the edit writes (sequence.ts)
 */
import { plus } from "../../clock-types.js";
import type { Tau, FormattedWord, AlignmentWord } from "../../types.js";
import { trackWordsToRaw } from "../../text-layer.js";
import { invalidateAlignment, storeWords } from "../../doc-helpers.js";
import { resolvedAlignmentForTrack } from "../../active-words.js";
import { wordSliceIndex } from "../../word-slice.js";
import { isActiveAudioTau } from "../../coordinate-clock.js";
import { renderFormattedWords, pairTextWithAlignment } from "../../text/formatted-word.js";
import { refreshClips, renderTrackClips } from "../clip-text.js";
import type { Handler } from "../apply-context.js";

/**
 * FULL-FIDELITY track replace (T4 of clean-into-descript.md). Replace a whole track
 * from timed `FormattedWord[]` — NOT count-locked. Sets the canonical alignment
 * wholesale, then re-renders each scene tau + the standalone Transcript from the words
 * at least half inside that tau's audio span (lib/word-slice.ts). Because words place by TIME (not
 * position), word count can change freely: merges (N→1), splits (1→N), and paragraph
 * breaks (the `\n` carried in `trailing`) all land correctly. Pair with a trailing
 * rebuildSequenceAlignment to roll up.
 */
export const setTrackWords: Handler<"setTrackWords"> = (ctx, edit) => {
  const { doc } = ctx;
  const project = ctx.project();
  // A source ref is SHARED — the same recording can back SequenceScenes in multiple sequences
  // (see docs/document-format.md → "The four layers" → Sharing). ALL of them read this one
  // alignment, so replacing it here must re-render EVERY consumer, not just the first — a
  // sequence a scope leaves out included (its scenes come from the document, not `tracks`).
  const consumers = project.tracks.filter((t) => t.mediaRef.id === edit.trackMediaRefId);
  if (consumers.length === 0) throw new Error(`setTrackWords: track ${edit.trackMediaRefId} not found`);
  const inScope = new Set(consumers.map((t) => t.scene.id));
  const outOfScope = project.scope
    ? (doc.sequenceScenes ?? []).filter((sc) => !inScope.has(sc.id) && sc.timeline.superTau.taus.some((x) => x.audioSegment?.mediaRefId === edit.trackMediaRefId))
    : [];

  const words = [...edit.newWords].sort((a, b) => a.startTime - b.startTime);

  // 1) Replace the canonical alignment wholesale (every track.alignment aliases this array).
  const meta = consumers[0].mediaRef.voiceover?.metadata;
  if (!meta) throw new Error(`setTrackWords: track ${edit.trackMediaRefId} has no voiceover metadata`);
  // A word the edit leaves where it was keeps what the app stored on it besides its text and
  // times (`attrs`: the app's filler/correction flags, `tag`, `extra`). Rebuilt from the bare
  // word, times and speaker alone, every such word lost them on any track edit, even one that
  // only moves a break. In other capitals, in the same place, it is the same word.
  const stored = new Map<string, AlignmentWord>();
  for (const a of meta.alignment ?? []) stored.set(`${a.word.toLowerCase()}|${a.startTime}|${a.endTime}`, a);
  const alignment = trackWordsToRaw(words).map(({ attrs: _a, tag: _t, extra: _e, ...w }) => {
    // the flags come from the stored word only: a word the edit moved is not that word any more
    const old = stored.get(`${w.word.toLowerCase()}|${w.startTime}|${w.endTime}`);
    return {
      ...w,
      ...(old?.attrs !== undefined ? { attrs: old.attrs } : {}),
      ...(old?.tag !== undefined ? { tag: old.tag } : {}),
      ...(old?.extra !== undefined ? { extra: old.extra } : {}),
    };
  });
  storeWords(meta, { alignment });

  // 2) Re-render every SequenceScene reading this ref + 3) each standalone Transcript for it,
  //    by time-assignment. (Sibling sequences still need their combined rolled up — the caller
  //    fans a rebuildSequenceAlignment out to every affected sequence.)
  for (const t of consumers) renderTrackClips(t.scene.timeline.superTau.taus, words);
  for (const sc of outOfScope) renderTrackClips(sc.timeline.superTau.taus, words);
  for (const transcript of doc.transcripts ?? []) {
    if (transcript.transcriptVoiceoverRefId === edit.trackMediaRefId) {
      renderTrackClips(transcript.timeline?.superTau?.taus ?? [], words);
    }
  }

  // 4) The clips that play the recording itself.
  refreshClips(doc, new Map([[edit.trackMediaRefId, () => words]]));

  invalidateAlignment(doc);
  ctx.stale();
};

/** Change named words' trailing on one track scene: each clip holding one is paired with its
 *  own text, the trailings swapped, and rendered back. Nothing is written unless every word is
 *  found exactly once with the trailing the edit expects, in a clip whose text renders back as
 *  itself; otherwise it throws naming each word it refuses. */
export const setTrackTrailings: Handler<"setTrackTrailings"> = (ctx, edit) => {
  const { doc } = ctx;
  const project = ctx.project();
  const track = project.tracks.find((t) => t.mediaRef.id === edit.trackMediaRefId && t.scene.id === edit.sceneId);
  if (!track) throw new Error(`setTrackTrailings: track scene ${edit.sceneId} on ${edit.trackMediaRefId} not found`);
  const key = (startTime: number, bare: string) => `${startTime}|${bare}`;
  const want = new Map(edit.words.map((w) => [key(w.startTime, w.bare), w]));
  const found = new Map<string, number>();
  const refused: string[] = [];
  const writes: { tau: Tau; text: string }[] = [];
  const taus = track.scene.timeline.superTau.taus;
  const wordsIn = wordSliceIndex(resolvedAlignmentForTrack(taus, track.alignment));
  for (const tau of taus) {
    if (!isActiveAudioTau(tau)) continue;
    const seg = tau.audioSegment;
    const raw = wordsIn(seg.offset, plus(seg.offset, seg.duration));
    if (raw.length === 0) continue;
    let paired: FormattedWord[];
    try {
      paired = pairTextWithAlignment(tau.text?.string ?? "", raw);
    } catch {
      continue; // a clip that does not pair holds none of the named words as text
    }
    let hit = false;
    const out = paired.map((w) => {
      const k = key(w.startTime, w.bare);
      const c = want.get(k);
      if (!c) return w;
      found.set(k, (found.get(k) ?? 0) + 1);
      if (w.trailing !== c.from) {
        refused.push(`"${c.bare}" @${c.startTime}: its trailing is ${JSON.stringify(w.trailing)}, not ${JSON.stringify(c.from)}`);
        return w;
      }
      hit = true;
      return { ...w, trailing: c.to };
    });
    if (!hit) continue;
    if (renderFormattedWords(paired) !== tau.text?.string) {
      refused.push(`clip ${tau.id.slice(0, 8)}: its text does not render back from its words, so it cannot be changed word by word`);
      continue;
    }
    writes.push({ tau, text: renderFormattedWords(out) });
  }
  for (const w of edit.words) {
    const n = found.get(key(w.startTime, w.bare)) ?? 0;
    if (n === 0) refused.push(`"${w.bare}" @${w.startTime}: no longer on the track`);
    else if (n > 1) refused.push(`"${w.bare}" @${w.startTime}: in ${n} clips`);
  }
  if (refused.length) throw new Error(`setTrackTrailings: ${refused.length} word(s) refused on track scene "${track.scene.name ?? edit.sceneId}": ${refused.join("; ")}`);
  for (const { tau, text } of writes) tau.text = { ...tau.text, string: text };
  invalidateAlignment(doc);
  ctx.stale();
};

export const setTranscriptTauText: Handler<"setTranscriptTauText"> = (ctx, edit) => {
  const { doc } = ctx;
  for (const tr of doc.transcripts ?? []) {
    const taus = tr.timeline?.superTau?.taus ?? [];
    const i = taus.findIndex((t) => t.id === edit.tauId);
    if (i < 0) continue;
    taus[i] = { ...taus[i], text: { ...taus[i].text, string: edit.text } };
    ctx.stale();
    return;
  }
  throw new Error(`setTranscriptTauText: transcript tau ${edit.tauId} not found`);
};
