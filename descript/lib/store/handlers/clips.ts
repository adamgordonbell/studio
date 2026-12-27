/**
 * clips.ts — the edits that change a timeline's list of clips: replaceTau, moveTaus, insertTaus,
 * restoreTaus.
 *
 *   in      clips by id, and the spans that take their place
 *   out     the list with new clips in it, their text and highlights carved from the old one
 *   owns    which piece keeps the clip's id and its effects' ids
 *   not     the words of a sequence, which a rebuild after the edit writes; anchors, which the
 *           batch re-places at its end (apply-edits.ts)
 */
import type { Tau, DescriptDocument, Effect, TextAttribute, TimedTau } from "../../types.js";
import { invalidateAlignment, sequenceLabel } from "../../doc-helpers.js";
import { keptByPieces, type KeptFields } from "../../clip-piece.js";
import { clipAt, found } from "../../address.js";
import { renderedDuration } from "../../coordinate-clock.js";
import { uniqueId } from "../../doc-ids.js";
import { isSpacer } from "../../spacer.js";
import { eachEffect } from "../../effects.js";
import { carveAttributes, carveSource, carveText, rawAlignmentOf } from "../carve.js";
import { buildSpecText, mediaWords, warnOfOtherWords } from "../clip-text.js";
import { bringBack, pinStartCard } from "../anchors.js";
import { makeTau } from "../make.js";
import { plus } from "../../clock-types.js";
import { sliceFormattedWords } from "../../text/resolve-formatted-words.js";
import { wordsInSpan } from "../../word-slice.js";
import type { Handler } from "../apply-context.js";
import type { TauSpec } from "../types.js";

/** Silence for as long as before, in however many clips: a sequence's stored words and their sources name
 *  no silent clip, so nothing about it changes. Sound for silence, or a shorter one, does change it. */
const sameSilence = (was: Tau, now: TauSpec[]): boolean =>
  isSpacer(was.audioSegment) && now.every(isSpacer) &&
  Math.abs(now.reduce((s, n) => s + (n.duration ?? 0) / (n.speed || 1), 0) - renderedDuration(was.audioSegment)) < 1e-6;

export const replaceTau: Handler<"replaceTau"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const project = ctx.project();
  const { taus, index, addr, tau: originalTau } = found("replaceTau", clipAt(project, edit.tauId));
  if (addr.on === "track" && !sameSilence(originalTau, edit.newTaus)) {
    const stale = project.sequences.filter((s) => s.tracks.some((t) => t.scene.id === addr.id) && !ctx.willRebuild(s.mediaRef.id));
    if (stale.length > 0) {
      throw new Error(`replaceTau: ${edit.tauId} is a track clip, and the batch has no rebuildSequenceAlignment after it for ${stale.map((s) => `"${sequenceLabel(s) || s.mediaRef.id}"`).join(", ")}: the words of the sequence and its compositions would no longer match (lib/track-sequences.ts makes the rebuilds)`);
    }
  }

  // Look up pre-computed formattedWords for validation and text carving
  const from = carveSource(project, addr, originalTau);

  // Carve original text across new specs when text is omitted
  const carvedTexts = carveText(from, originalTau, edit.newTaus);

  // What each piece keeps of the clip, where its spec does not say (lib/clip-piece.ts)
  const kept = keptByPieces(originalTau, edit.newTaus, edit.trim);
  const attributes = carveAttributes(from, originalTau, edit.newTaus, carvedTexts, edit.trim);

  // Build new taus from specs
  const newTaus: Tau[] = edit.newTaus.map((given, i) => {
    if (!hasSpan(given)) {
      throw new Error("replaceTau: offset and duration are required");
    }
    // A piece that is all of the clip is as long as the clip was, to the last bit: the end less the start
    // can miss that. A recorded clip has its own number.
    const was = originalTau.audioSegment;
    const spec = was && !given.clip && given.offset === was.offset && Math.abs(given.duration - was.duration) < 1e-9 ? { ...given, duration: was.duration } : given;
    const text = spec.text ?? carvedTexts[i];
    if (spec.text !== undefined) {
      // a track clip has every word the recording has there, one that a silence took from the track's
      // words too: undoing it gives the word back
      const said = from.on === "track"
        ? wordsInSpan(rawAlignmentOf(project, spec.mediaRefId), spec.offset, plus(spec.offset, spec.duration)).map((w) => w.word)
        : sliceFormattedWords(from.refWords, spec.offset, spec.duration).map((w) => w.bare);
      warnOfOtherWords(spec.text, said, spec.offset, spec.duration);
    }

    const tau = clipOf(spec, text, attributes[i], kept[i]);

    // First new tau reuses original ID for marker stability. Later pieces (a mid-clip cut /
    // range-delete splits one tau into 2+) get a DETERMINISTIC id seeded off the original id
    // and the piece index — not makeTau's randomUUID — so an independent re-apply of the same
    // edit (the client's optimistic apply vs the server's authoritative apply) mints identical
    // ids and the two docs hash-equal (the tripwire confirm, R4).
    //
    // Salted where a piece of an earlier split still has the id (lib/doc-ids.ts).
    // A clip as it once was is that one again.
    const old = spec.clip && !ids.has(spec.clip.id) ? spec.clip.id : undefined;
    if (old) ids.claim(old);
    if (old && i === 0) ids.release(originalTau.id);
    tau.id = old ?? (i === 0 ? originalTau.id : ids.mint(originalTau.id + "|piece" + i));

    return tau;
  });

  giveRepeatedEffectsNewIds(doc, originalTau, newTaus);

  // Splice new taus into position. Marker/card re-anchoring is handled once for
  // the whole batch by the batch (save before, reanchor after) — doing it
  // here per-splice re-saved from shrinking timelines and ratcheted late anchors
  // onto the last tau on silence passes.
  taus.splice(index, 1, ...newTaus);
  if (newTaus.length === 0) ids.release(originalTau.id);

  // The edit reads the clip list through the same array this spliced: no re-resolve.
  invalidateAlignment(doc);
};

/**
 * No two effects may share an id (lib/effects.ts). The pieces of a clip come with the clip's
 * effects, ids and all (a clip inserted beside another may bring that one's): the first to have an id keeps it, and an effect whose id an earlier piece
 * or any other clip of the document has gets a new one, seeded so that every apply of the same
 * edit mints the same.
 */
function giveRepeatedEffectsNewIds(doc: DescriptDocument, original: Tau | undefined, newTaus: Tau[]): void {
  if (!newTaus.some((t) => t.audioSegment?.effects?.length)) return;
  const own = new Set<unknown>();
  if (original) eachEffect(original, "", (e) => own.add(e));
  const taken = new Set<string>();
  const { compositions, transcripts, sequenceScenes, pinScenes } = doc;
  eachEffect({ compositions, transcripts, sequenceScenes, pinScenes }, "", (e) => {
    if (e.id && !own.has(e)) taken.add(e.id);
  });
  for (const tau of newTaus) {
    const a = tau.audioSegment;
    if (!a?.effects?.length) continue;
    // copies: a piece's effects may be the very objects the clip (or the edit) holds, and through
    // JSON, as the fades are: a shared apply hands out proxies, which structuredClone refuses
    a.effects = (JSON.parse(JSON.stringify(a.effects)) as Effect[]).map((e) => {
      if (e.id && taken.has(e.id)) {
        e.id = uniqueId(`${tau.id}|effect|${e.id}`, taken);
      } else if (e.id) taken.add(e.id);
      return e;
    });
  }
}

type SpanSpec = TauSpec & { offset: number; duration: number };
const hasSpan = (spec: TauSpec): spec is SpanSpec => spec.offset !== undefined && spec.duration !== undefined;

/** The clip a spec asks for. `kept`: what it keeps of the clip it is a piece of, where the spec does not say. */
function clipOf(spec: SpanSpec, text: string, attributes: TextAttribute[] = [], kept: KeptFields = {}): TimedTau {
  const tau = makeTau({
    text,
    mediaRefId: spec.mediaRefId,
    offset: spec.offset,
    duration: spec.duration,
    speed: spec.speed,
    gain: spec.gain,
    suppressAutoMerge: spec.suppressAutoMerge,
    effects: spec.effects ?? kept.effects,
  });

  tau.text.attributes = attributes;
  if (spec.isBlocked) tau.isBlocked = true;
  const keep = {
    channels: spec.channels ?? kept.channels,
    audioFades: spec.audioFades ?? kept.audioFades,
    videoFades: spec.videoFades ?? kept.videoFades,
  };
  if (spec.ignoreAlignment ?? kept.ignoreAlignment) tau.ignoreAlignment = true;
  if (keep.channels) tau.audioSegment.channels = keep.channels;
  if (Object.keys(keep.audioFades ?? {}).length > 0) tau.audioSegment.audioFades = keep.audioFades;
  if (Object.keys(keep.videoFades ?? {}).length > 0) tau.audioSegment.videoFades = keep.videoFades;
  if (spec.defaultSpeakerId) tau.defaultSpeaker = { speakerId: spec.defaultSpeakerId };
  if (spec.clip) {
    // the clip as it was: every field but id, text and span (an undo's re-join), in the order
    // it had them (id and text first, as every clip has them)
    const { attributes = [], blank, audioSegment, ...rest } = structuredClone(spec.clip);
    const text = { ...tau.text, attributes, ...(blank !== undefined && tau.text.string.trim() === "" ? { string: blank } : {}) };
    const seg = audioSegment ? { ...audioSegment, offset: tau.audioSegment.offset, duration: spec.duration } : tau.audioSegment;
    const ordered: Record<string, unknown> = { id: tau.id, text };
    for (const k of Object.keys(spec.clip)) {
      if (k === "id" || k === "attributes" || k === "blank") continue;
      ordered[k] = k === "audioSegment" ? seg : (rest as Record<string, unknown>)[k];
    }
    for (const k of Object.keys(tau)) if (!(k in ordered)) ordered[k] = (tau as unknown as Record<string, unknown>)[k];
    for (const k of Object.keys(tau)) delete (tau as unknown as Record<string, unknown>)[k];
    Object.assign(tau, ordered);
  }
  return tau;
}

/** Reorder composition clips in place. The moved taus keep their ids, so the commit diff
 *  sees the same objects at new positions; anchors are re-placed by the batch reanchor
 *  (source coordinates), which also restores component order. */
export const moveTaus: Handler<"moveTaus"> = (ctx, edit) => {
  const { doc } = ctx;
  const project = ctx.project();
  if (edit.tauIds.length === 0) throw new Error("moveTaus: no taus to move");
  if (new Set(edit.tauIds).size !== edit.tauIds.length) throw new Error("moveTaus: a tau is listed twice");
  const rc = project.compositions.find((c) => c.composition.timeline.superTau.taus.some((t) => t.id === edit.tauIds[0]));
  if (!rc) throw new Error(`moveTaus: tau ${edit.tauIds[0]} is not in any composition`);
  const taus = rc.composition.timeline.superTau.taus;
  const byId = new Map(taus.map((t) => [t.id, t]));
  const moving = edit.tauIds.map((id) => {
    const t = byId.get(id);
    if (!t) throw new Error(`moveTaus: tau ${id} is not in composition "${rc.composition.name}"`);
    return t;
  });
  if (edit.beforeTauId !== null) {
    if (!byId.has(edit.beforeTauId)) throw new Error(`moveTaus: target tau ${edit.beforeTauId} is not in composition "${rc.composition.name}"`);
    if (edit.tauIds.includes(edit.beforeTauId)) throw new Error("moveTaus: the target is one of the moved taus");
  }
  const lifted = new Set(edit.tauIds);
  const rest = taus.filter((t) => !lifted.has(t.id));
  const at = edit.beforeTauId === null ? rest.length : rest.findIndex((t) => t.id === edit.beforeTauId);
  rest.splice(at, 0, ...moving);
  taus.splice(0, taus.length, ...rest);
  invalidateAlignment(doc);
  // Comp start times and paired words shift with the order — re-resolve.
  ctx.stale();
};

/** New composition clips after an anchor tau, or before it. The anchor is a place, and the carving context of a
 *  clip of its own recording; it is not modified. A clip of another recording has that one's words. */
export const insertTaus: Handler<"insertTaus"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const project = ctx.project();
  const { taus, index, addr, tau: anchor } = found("insertTaus", clipAt(project, edit.afterTauId ?? edit.beforeTauId));
  if (addr.on !== "comp") throw new Error("insertTaus: only composition clips can be inserted");
  const before = edit.beforeTauId !== undefined;
  const carved = carveText(carveSource(project, addr, anchor), anchor, edit.newTaus);
  const inserted = edit.newTaus.map((spec, i) => {
    if (!hasSpan(spec)) throw new Error("insertTaus: offset and duration are required");
    const { mediaRefId } = spec;
    const elsewhere = mediaRefId && mediaRefId !== anchor.audioSegment?.mediaRefId;
    if (elsewhere && !mediaWords(project, mediaRefId).length) throw new Error(`insertTaus: recording ${mediaRefId} has no words`);
    const tau = clipOf(spec, spec.text ?? (elsewhere ? buildSpecText(project, { ...spec, mediaRefId }) : carved[i]));
    // A clip as it once was is that one again (a pause redone).
    if (spec.clip && !ids.has(spec.clip.id)) ids.claim((tau.id = spec.clip.id));
    else tau.id = ids.mint(`${anchor.id}|${before ? "before" : "insert"}${i}`);
    return tau;
  });
  giveRepeatedEffectsNewIds(doc, undefined, inserted);
  taus.splice(before ? index : index + 1, 0, ...inserted);
  invalidateAlignment(doc);
  ctx.stale();
};

export const restoreTaus: Handler<"restoreTaus"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const comp = doc.compositions.find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`restoreTaus: composition ${edit.compositionId} not found`);
  const { taus } = comp.timeline.superTau;
  const index = edit.beforeTauId === null ? taus.length : taus.findIndex((t) => t.id === edit.beforeTauId);
  if (index < 0) throw new Error(`restoreTaus: tau ${edit.beforeTauId} not in composition "${comp.name}"`);
  const back = edit.newTaus.map((spec) => {
    const tau = clipOf(spec, spec.text);
    if (ids.has(spec.clip.id)) tau.id = ids.mint(`${spec.clip.id}|restored`);
    else ids.claim((tau.id = spec.clip.id));
    return tau;
  });
  giveRepeatedEffectsNewIds(doc, undefined, back);
  taus.splice(index, 0, ...back);
  if (index === 0) pinStartCard(comp.timeline); // or the next card would be taken for it
  if (edit.wentWith && back[0]) {
    bringBack(doc, comp, edit.wentWith, back[0]);
    ids.reread();
  }
  invalidateAlignment(doc);
  ctx.stale();
};
