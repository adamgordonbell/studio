/**
 * sequence.ts — the edits on a combined sequence: its words, its length, what plays it, the
 * effects on a track.
 *
 *   in      a sequence, by its combined media ref
 *   out     its words written from its tracks or from the edit, and the clips that play it to match
 *   not     how words are merged and written (sequence-alignment.ts, lib/sequence-words.ts,
 *           lib/sequence-breaks.ts)
 */
import { plus } from "../../clock-types.js";
import { invalidateAlignment } from "../../doc-helpers.js";
import { applySetSequenceBreaks } from "../../sequence-breaks.js";
import { applySetSequenceWords } from "../../sequence-words.js";
import { clipsCiting } from "../clip-text.js";
import { workCounters, type Handler } from "../apply-context.js";
import { rebuildSequenceFromTracks } from "../sequence-alignment.js";

/**
 * Rebuild the four parallel structures of a combined sequence consistently
 * from per-track data, applying cross-talk dedup. Use this when recovery has
 * to add words back to the combined alignment that were missing — e.g. when
 * Descript's original merger suppressed cross-talk during a corrupt-word
 * window. validity-and-drift.md is the full reference for the invariant.
 *
 * Delegates the four-structure write to `rebuildSequenceFromTracks`
 * (lib/store/sequence-alignment.ts) — the only sanctioned site for direct
 * write of `combinedRef.voiceover.metadata.alignment`.
 */
export const rebuildSequenceAlignment: Handler<"rebuildSequenceAlignment"> = (ctx, edit) => {
  const project = ctx.project();
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) {
    const out = project.leftOut.find((x) => x.id === edit.sequenceMediaRefId);
    throw new Error(`rebuildSequenceAlignment: sequence ${edit.sequenceMediaRefId} not found${out ? `: ${out.reason}` : ""}`);
  }
  if (seq.tracks.length === 0) {
    throw new Error(`rebuildSequenceAlignment: sequence has no tracks`);
  }

  workCounters.transcriptRebuilds++;
  rebuildSequenceFromTracks(project, seq, { preserveCompText: edit.preserveCompText, base: edit.full ? undefined : ctx.rebuildBase(edit.sequenceMediaRefId), spans: edit.spans, storedTrailing: edit.storedTrailing, storedAround: edit.storedAround });

  invalidateAlignment(ctx.doc);
  // After the last edit nothing reads the words but the anchors, and a re-resolve is a pass over
  // the whole sequence that applyEdits makes again on its way out.
  if (!ctx.last) ctx.stale();
};

/** Stretch the sequence's length metadata after a length-changing scene edit
 *  (spread). The scenes themselves already carry the new length (sum of taus);
 *  this updates the two places that cache it: the sequence mediaRef's
 *  audio.duration and the combined transcript, which plays the whole sequence, nearly always in
 *  one clip. Of several, the one the time was put in grows and those after it move along. */
export const adjustSequenceDuration: Handler<"adjustSequenceDuration"> = (ctx, edit) => {
  const project = ctx.project();
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) throw new Error(`adjustSequenceDuration: sequence ${edit.sequenceMediaRefId} not found`);
  if (seq.mediaRef.audio) seq.mediaRef.audio.duration += edit.deltaSeconds;
  const clips = (seq.transcript?.timeline?.superTau?.taus ?? []).flatMap(({ audioSegment: a }) =>
    a?.mediaRefId === edit.sequenceMediaRefId && a.offset != null && a.duration != null ? [a] : []);
  const grows = Math.max(0, clips.map((a) => a.offset < edit.at - STRETCH_EPS).lastIndexOf(true));
  clips.forEach((a, i) => {
    if (i === grows) a.duration += edit.deltaSeconds;
    else if (i > grows) a.offset = plus(a.offset, edit.deltaSeconds);
  });
};

/** Shared with spread-edits' per-clip counter: which clips a stretch at `at` touches. */
export const STRETCH_EPS = 1e-6;

/** Renumber every clip of a composition or a layer pinning one of the sequences by value, in place. The clip
 *  objects themselves survive (same id, text, attributes, effects) — only `offset` or
 *  `duration` changes — so no re-resolve is needed: every resolved pointer still reads
 *  the mutated segment. */
export const stretchCompReferences: Handler<"stretchCompReferences"> = (ctx, edit) => {
  const { doc } = ctx;
  const seqIds = new Set<string>(edit.sequenceMediaRefIds);
  for (const { tau } of clipsCiting(doc, (id) => seqIds.has(id))) {
    const a = tau.audioSegment;
    if (a.offset == null || a.duration == null) continue;
    if (a.offset >= edit.at - STRETCH_EPS) a.offset = plus(a.offset, edit.delta);
    else if (a.offset + a.duration > edit.at + STRETCH_EPS) a.duration += edit.delta;
  }
  invalidateAlignment(doc);
};

export const setSequenceBreaks: Handler<"setSequenceBreaks"> = (ctx, edit) => {
  applySetSequenceBreaks(ctx.project(), edit);
  ctx.stale();
};

export const setSequenceWords: Handler<"setSequenceWords"> = (ctx, edit) => {
  applySetSequenceWords(ctx.project(), edit);
  ctx.stale();
};

export const setSceneEffects: Handler<"setSceneEffects"> = (ctx, edit) => {
  const { doc } = ctx;
  const scenes = doc.sequenceScenes || [];
  const scene = scenes.find((s) => s.id === edit.sceneId);
  if (!scene) {
    throw new Error(`setSceneEffects: scene ${edit.sceneId} not found`);
  }
  scene.effects = edit.effects;
};
