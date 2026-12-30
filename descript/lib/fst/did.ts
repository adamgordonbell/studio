/**
 * did.ts — what one write did, as it is heard.
 *
 *   in      the write as the engine ran it: the project it was made on, its edits, the project after them
 *   out     per composition and sequence, what is lost and gained, in which clip, when it plays and which
 *           words it is; and what changed that nobody hears, in words
 *   owns    reading an edit as something heard. Every kind of edit is answered for here
 *   not     what is recorded of it or how it is undone (recorded-row.ts), nor how it is printed (receipt.ts)
 *
 * It is read off the edits, never by comparing two documents: between two readings somebody else can have
 * written too, and that is not this write's doing. test/did-law.test.ts holds it to such a comparison.
 */
import { clipAt, trackOfScene, trackSpeakerName } from "../address.js";
import { clipName } from "../clip-name.js";
import { compLength, compPlaces, trackPlaces, type PlacedClip } from "../coordinate-clock.js";
import { sequenceLabel } from "../doc-helpers.js";
import { heardClips, type HeardClip } from "../heard.js";
import { getOrMake, must, pushTo } from "../maps.js";
import { cname } from "../pick-comp.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import { diffWords } from "../text/word-diff.js";
import { musicLayerSceneId } from "../store/handlers/pins.js";
import type { Edit } from "../store/types.js";
import { formatTimeHundredths } from "../utils.js";
import type { ResolvedComposition, ResolvedProject, ResolvedSequence, Tau } from "../types.js";
import { invertContiguousMerge, subtractBands, type Band } from "./action-log.js";
import { musicLayers, type MusicLayer } from "./music-view.js";
import type { AppliedWrite } from "./recorded-row.js";

/** [start, end], in seconds. */
export type Span = [number, number];
/** A stretch of sound lost or gained: when it plays (before the write if lost, after it if gained; in a
 *  composition or a sequence, whichever it is listed under) and which stretch of the clip's source it is. */
export interface Stretch {
  at: Span;
  source: Span;
  /** only this speaker's sound: the others play on, and nothing moves */
  track?: string;
  words?: string;
}
export interface ClipPlace { clip: string; at: Span; source: Span }
/** One clip of a composition that is heard differently. */
export interface ClipChange {
  clip: string;
  what: "changed" | "new" | "gone" | "moved";
  was?: ClipPlace;
  /** what is left of it: itself, and the clips it was split into */
  now?: ClipPlace[];
  lost?: Stretch[];
  gained?: Stretch[];
}
/** A stretch of text that is other words now. */
export interface WordsChange { lost?: string; gained?: string }
/** One composition or sequence that is heard differently, or says other words. */
export interface PlaceChange {
  composition?: string;
  sequence?: string;
  /** how long it plays, before and after */
  length: Span;
  clips?: ClipChange[];
  /** a sequence's: what each track plays no more, or again */
  lost?: Stretch[];
  gained?: Stretch[];
  /** its text written anew, where the sound is the same */
  words?: WordsChange[];
  layers?: { name: string; at: Span }[];
}
export interface Did {
  heard: PlaceChange[];
  /** what changed besides, each in a sentence */
  also: string[];
}

/** More words than this apart, and the whole stretch is given as one change. */
const MAX_EDITS = 400;
export function wordsChanged(was: string, now: string): WordsChange[] {
  const [a, b] = [was, now].map((t) => t.split(/\s+/).filter(Boolean));
  const hunks = diffWords(a, b, MAX_EDITS) ?? [{ a0: 0, a1: a.length, b0: 0, b1: b.length }];
  return hunks.map(({ a0, a1, b0, b1 }) => ({ ...(a1 > a0 ? { lost: a.slice(a0, a1).join(" ") } : {}), ...(b1 > b0 ? { gained: b.slice(b0, b1).join(" ") } : {}) }));
}

const overlap = (a: Span, b: Span): Span | null => (Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > 1e-3 ? [Math.max(a[0], b[0]), Math.min(a[1], b[1])] : null);
/** What `a` play of their sources and `bs` do not, each with the clip that plays it. */
const without = (a: readonly HeardClip[], bs: readonly HeardClip[]): { clip: HeardClip; span: Band }[] =>
  a.flatMap((clip) => subtractBands(clip.source, bs.filter((b) => b.ref === clip.ref && overlap(b.source, clip.source)).map((b) => b.source)).map((span) => ({ clip, span })));

const heardBy = (places: readonly PlacedClip<number, Tau>[]): Map<string, HeardClip> => new Map(heardClips(places).map((h) => [h.tau.id, h]));
const placed = ({ tau, start, end, source }: HeardClip): ClipPlace => ({ clip: clipName(tau.id), at: [start, end], source });
/** When a stretch of a clip's source plays. */
function whenIn({ start, end, source: [a, b] }: HeardClip, s: Span): Span {
  const rate = (end - start) / (b - a);
  return [start + (s[0] - a) * rate, start + (s[1] - a) * rate];
}
const soundsAs = (a: HeardClip, b: HeardClip): boolean => (a.tau.audioSegment?.speed ?? 1) === (b.tau.audioSegment?.speed ?? 1) && (a.tau.audioSegment?.gain ?? 1) === (b.tau.audioSegment?.gain ?? 1);

export function didOf({ pre, edits, after }: AppliedWrite): Did {
  const also: string[] = [];
  const old = new Map(pre.compositions.map((c) => [c.composition.id, c])), cur = new Map(after.compositions.map((c) => [c.composition.id, c]));
  const nameOf = (id: string): string => { const c = old.get(id) ?? cur.get(id); return c ? cname(c) : id; };
  const kept = <K, V>(make: (k: K) => V) => { const m = new Map<K, V>(); return (k: K): V => getOrMake(m, k, () => make(k)); };
  const compWas = kept((id: string) => heardBy(compPlaces(old.get(id)?.taus ?? []))), compNow = kept((id: string) => heardBy(compPlaces(cur.get(id)?.taus ?? [])));
  const inTrack = (p: ResolvedProject, scene: string) => [...heardBy(trackPlaces(trackOfScene(p, scene)?.scene.timeline.superTau.taus ?? [])).values()];
  const seqEnd = (s: ResolvedSequence | undefined) => Math.max(0, ...(s?.tracks ?? []).map((t) => trackPlaces(t.scene.timeline.superTau.taus).at(-1)?.end ?? 0));
  const seqIn = (p: ResolvedProject, ref: string) => p.sequences.find((s) => s.mediaRef.id === ref);

  // what each place comes to: made when something in it is told of
  const comps = new Map<string, { clips: Map<string, ClipChange>; layers?: PlaceChange["layers"]; words?: WordsChange[] }>();
  const inComp = kept((id: string) => { const c = { clips: new Map<string, ClipChange>() }; comps.set(id, c); return c as NonNullable<ReturnType<typeof comps.get>>; });
  const seqs = new Map<string, Pick<PlaceChange, "words"> & { lost: Stretch[]; gained: Stretch[] }>();
  const inSeq = kept((ref: string) => { const s = { lost: [], gained: [] }; seqs.set(ref, s); return s as NonNullable<ReturnType<typeof seqs.get>>; });

  // a sequence's text made again changes its compositions' beyond what is silenced: a word another speaker
  // said under it comes to light. So the texts are compared, and no stretch gives its words
  const retold = edits.some((e) => e.type === "rebuildSequenceAlignment" || e.type === "setTrackWords" || e.type === "setSequenceWords" || (e.type === "swapParts" && e.parts.some((x) => x.at[0] === "mediaLibrary")));
  /** The words in `span` that `a` hold and `b` do not: a word goes with the clip that has most of it. */
  const said = (a: readonly HeardClip[], b: readonly HeardClip[], ref: string, span: Span): { words?: string } => {
    if (retold) return {};
    const words = pre.sequenceWordsById.get(ref) ?? [];
    const within = (hs: readonly HeardClip[]) => new Set(hs.filter((h) => h.ref === ref).flatMap((h) => sliceFormattedWords(words, h.source[0], h.source[1] - h.source[0])));
    const stay = within(b);
    const text = [...within(a)].filter((w) => !stay.has(w) && (w.startTime + w.endTime) / 2 >= span[0] - 1e-3 && (w.startTime + w.endTime) / 2 <= span[1] + 1e-3).map((w) => w.formatted + w.trailing).join("").replace(/\s+/g, " ").trim();
    return text ? { words: text } : {};
  };
  /** What `was` played and `now` does not, and the other way round. */
  const replaced = (was: readonly HeardClip[], now: readonly HeardClip[]) => {
    const [lost, gained] = ([[was, now], [now, was]] as const).map(([a, b]) => without(a, b).map(({ clip, span }): Stretch => ({ at: whenIn(clip, span), source: span, ...said(a, b, clip.ref, span) })));
    return { lost, gained };
  };
  const note = (comp: string, id: string, { lost, gained }: { lost: Stretch[]; gained: Stretch[] }, now: readonly HeardClip[], what?: "moved" | "changed") => {
    if (!lost.length && !gained.length && !what) return;
    const { clips } = inComp(comp), was = compWas(comp).get(id);
    const c = clips.get(id) ?? { clip: clipName(id), what: "changed", ...(was ? { was: placed(was) } : {}), ...(now.length ? { now: now.map(placed) } : {}) };
    if (lost.length) c.lost = [...(c.lost ?? []), ...lost];
    if (gained.length) c.gained = [...(c.gained ?? []), ...gained];
    c.what = !c.was ? "new" : !c.now ? "gone" : what === "moved" ? what : "changed";
    clips.set(id, c);
  };
  /** A composition whose clips were edited: each clip a write named, and what stands in its place: itself, and
   *  the new clips after it that play of what it did. Any other new clip is a new one. */
  const recut = (comp: string, named: ReadonlySet<string>) => {
    const was = compWas(comp), now = compNow(comp), known = new Set(old.get(comp)?.taus.map((t) => t.id));
    const pieces = new Map<string, HeardClip[]>([...named].map((id) => [id, []]));
    let owner: string | undefined;
    for (const { id } of cur.get(comp)?.taus ?? []) {
      if (known.has(id)) owner = named.has(id) ? id : undefined;
      const h = now.get(id), o = owner === undefined ? undefined : was.get(owner);
      if (!h || (known.has(id) && !owner)) continue;
      if (owner !== undefined && (id === owner || (o?.ref === h.ref && overlap(o.source, h.source)))) pushTo(pieces, owner, h);
      else note(comp, id, replaced([], [h]), [h]);
    }
    for (const [id, now] of pieces) {
      const o = was.get(id);
      note(comp, id, replaced(o ? [o] : [], now), now, o && now.some((h) => !soundsAs(o, h)) ? "changed" : undefined);
    }
  };
  /** The text of the compositions that play `ref`, compared: it was written anew. */
  const rewritten = (ref: string) => {
    const text = (s: ResolvedSequence | undefined) => (s?.formattedWords ?? []).map((w) => w.formatted + w.trailing).join("");
    const heard = (places: Map<string, HeardClip>) => [...places.values()].map((h) => h.tau.text.string).join(" ");
    const words = wordsChanged(text(seqIn(pre, ref)), text(seqIn(after, ref)));
    if (words.length) inSeq(ref).words = words;
    for (const [id, c] of old) {
      if (!c.taus.some((t) => t.audioSegment?.mediaRefId === ref)) continue;
      const own = wordsChanged(heard(compWas(id)), heard(compNow(id)));
      if (own.length) inComp(id).words = own;
    }
  };
  const compOfClip = (tauId: string): string | undefined => { const at = clipAt(pre, tauId); return "reason" in at || at.addr.on !== "comp" ? undefined : at.addr.id; };
  const scene = (id: string) => { const t = trackOfScene(pre, id); return t ? trackSpeakerName(pre, t) ?? t.scene.name ?? clipName(id) : clipName(id); };
  const heading = (e: { compositionId: string }, what: string) => also.push(`"${nameOf(e.compositionId)}": ${what}`);
  const layer = (e: Extract<Edit, { type: "addAudioPin" | "addMusicLayer" }>, offset: number, at?: Span) => {
    const start = (compNow(e.compositionId).get(e.anchorTauId)?.start ?? 0) + offset;
    const c = inComp(e.compositionId);
    c.layers = [...(c.layers ?? []), { name: e.name ?? after.mediaRefById.get(e.mediaRefId)?.displayName ?? clipName(e.mediaRefId), at: at ?? [start, start + e.duration] }];
  };

  // a merge writes one clip where there were several, and plays the same
  const merged = invertContiguousMerge(pre, edits) !== null;
  const cutIn = new Map<string, Set<string>>(), silencedIn = new Set<string>();
  const cut = (comp: string | undefined, id?: string) => { if (comp !== undefined) cutIn.set(comp, (cutIn.get(comp) ?? new Set<string>()).add(id ?? "")); };
  for (const e of edits) {
    switch (e.type) {
      case "replaceTau": {
        // one a batch made itself is not in `pre`: the clip it came of was named too
        const at = merged ? undefined : clipAt(pre, e.tauId);
        if (!at || "reason" in at) break;
        if (at.addr.on === "comp") cut(at.addr.id, e.tauId);
        else silencedIn.add(at.addr.id);
        break;
      }
      case "insertTaus": cut(compOfClip(e.afterTauId ?? e.beforeTauId)); break;
      case "restoreTaus":
        cut(e.compositionId);
        // what stood on the last clip comes back with it
        for (const taken of Object.values(e.wentWith?.components ?? {})) for (const { was } of taken) if ("text" in was && typeof was.text === "string") heading(e, `the heading “${was.text}” is back`);
        break;
      case "moveTaus": for (const t of e.tauIds) { const id = compOfClip(t), h = id && compNow(id).get(t); if (h) note(id, t, { lost: [], gained: [] }, [h], "moved"); } break;
      case "stretchCompReferences":
        // time put into the sequence, or taken out, inside a clip that plays across it
        for (const [id] of old) for (const h of compWas(id).values()) {
          if (!(e.sequenceMediaRefIds as string[]).includes(h.ref) || h.source[0] >= e.at || h.source[1] <= e.at) continue;
          const span: Span = [e.at, e.at + Math.abs(e.delta)], here = compNow(id).get(h.tau.id);
          note(id, h.tau.id, e.delta > 0 ? { lost: [], gained: here ? [{ at: whenIn(here, span), source: span }] : [] } : { lost: [{ at: whenIn(h, span), source: span }], gained: [] }, here ? [here] : []);
        }
        break;
      case "adjustSequenceDuration": inSeq(e.sequenceMediaRefId); also.push(`${Math.abs(e.deltaSeconds).toFixed(2)} s of silence ${e.deltaSeconds > 0 ? "put into" : "taken out of"} every track of the sequence at seq ${e.at.toFixed(2)}`); break;
      case "setTrackWords": for (const s of pre.sequences) if (s.tracks.some((t) => t.mediaRef.id === e.trackMediaRefId)) rewritten(s.mediaRef.id); rewritten(e.trackMediaRefId); break;
      case "setSequenceWords": rewritten(e.sequenceMediaRefId); break;
      case "rebuildSequenceAlignment": rewritten(e.sequenceMediaRefId); break;
      case "setSequenceBreaks": also.push(`${e.breaks.length} break(s) of the sequence's text set`); break;
      case "setTrackTrailings": also.push(`${e.words.length} break(s) of ${scene(e.sceneId)}'s text set`); break;
      case "setTranscriptTauText": also.push(`a recording's own transcript says “${e.text.trim().slice(0, 60)}”`); break;
      case "addAudioPin": layer(e, 0); break;
      case "addMusicLayer": {
        const c = cur.get(e.compositionId), id = musicLayerSceneId(e), l = c && musicLayers(after.doc, c).find((x) => x.id === id);
        layer(e, e.offsetFromBaseTime, l && [l.start, l.end]);
        break;
      }
      case "setMarkers": heading(e, `its headings are now ${e.markers.map((m) => `“${m.text}”`).join(", ") || "none"}`); break;
      case "setMarkerTexts": for (const t of e.texts) heading(e, `a heading is now “${t.text}”`); break;
      case "setMarkerAnchors": heading(e, `${e.anchors.length} heading(s), card(s) or layer(s) put at another word`); break;
      case "setSceneEffects": also.push(`${scene(e.sceneId)} has other effects (${e.effects.length}): all of it sounds different`); break;
      case "addMediaRef": also.push(`the recording "${e.mediaRef.displayName ?? e.mediaRef.name ?? e.mediaRef.id}" added`); break;
      case "setVideoCardSource": heading(e, "a card shows another picture"); break;
      case "sortCompositionComponents": heading(e, "its cards and headings put in order"); break;
      case "remintDuplicateEffectIds": case "remintDuplicateCardLayerIds": also.push("an id that several things had is one thing's now"); break;
      case "swapParts": {
        const inList = (list: string) => new Set(e.parts.flatMap(({ at: [a, b] }) => (a === list && typeof b === "object" && b.id !== undefined ? [b.id] : [])));
        for (const id of inList("compositions")) {
          const now = new Map(cur.get(id)?.taus.map((t) => [t.id, JSON.stringify(t)]));
          cut(id);
          for (const t of old.get(id)?.taus ?? []) if (now.get(t.id) !== JSON.stringify(t)) cut(id, t.id);
        }
        for (const id of inList("sequenceScenes")) silencedIn.add(id);
        for (const { at: [a, b, c] } of e.parts) if (a === "mediaLibrary" && b === "mediaRefs" && typeof c === "object" && c.id !== undefined && seqIn(pre, c.id)) rewritten(c.id);
        const music = musicChanged(pre, after);
        also.push(...(music.length ? music : ["each part it names is as it was recorded"]));
        break;
      }
      // told of below, by its length
      case "addComposition": case "copyComposition": case "deleteComposition": case "addSequence": case "deleteSequence": break;
      default: e satisfies never;
    }
  }

  /** The pauses put into a composition, taken out of it, or made another length: clips that play nothing, so no clip is heard differently. */
  const pauses = (comp: string) => {
    const gapsOf = (c: { taus: readonly Tau[] } | undefined) => new Map(compPlaces(c?.taus ?? []).filter(({ tau, start, end }) => tau.audioSegment && !tau.audioSegment.mediaRefId && end > start).map((p) => [p.tau.id, p]));
    const [was, now] = [gapsOf(old.get(comp)), gapsOf(cur.get(comp))];
    for (const [a, b, what] of [[was, now, "taken out"], [now, was, "put in"]] as const)
      for (const [id, { start, end }] of a) if (!b.has(id)) { inComp(comp); heading({ compositionId: comp }, `a pause of ${(end - start).toFixed(2)} s ${what} at ${formatTimeHundredths(start)}`); }
    for (const [id, a] of was) {
      const b = now.get(id), [from, to] = [a.end - a.start, b ? b.end - b.start : a.end - a.start];
      if (Math.abs(to - from) > 1e-6) { inComp(comp); heading({ compositionId: comp }, `a pause of ${from.toFixed(2)} s made ${to.toFixed(2)} s at ${formatTimeHundredths(a.start)}`); }
    }
  };
  for (const [comp, ids] of cutIn) { recut(comp, ids); pauses(comp); }
  for (const id of silencedIn) {
    const was = inTrack(pre, id), now = inTrack(after, id), track = trackOfScene(pre, id), seq = pre.sequences.find((s) => track && s.tracks.includes(track));
    const { lost, gained } = replaced(was, now);
    if (!seq || lost.length + gained.length === 0) continue;
    inSeq(seq.mediaRef.id).lost.push(...lost.map((s) => ({ ...s, track: scene(id) })));
    inSeq(seq.mediaRef.id).gained.push(...gained.map((s) => ({ ...s, track: scene(id) })));
  }

  // what the compositions play of the sequences that changed under them
  for (const [ref, { lost, gained }] of seqs)
    for (const [way, list, where] of [["lost", lost, compWas], ["gained", gained, compNow]] as const)
      for (const id of cur.keys()) for (const h of where(id).values()) {
        if (h.ref !== ref) continue;
        const heard = list.flatMap((s): Stretch[] => { const o = overlap(h.source, s.at); return o ? [{ at: whenIn(h, o), source: o, ...(s.track ? { track: s.track } : {}) }] : []; });
        const here = compNow(id).get(h.tau.id);
        if (heard.length) note(id, h.tau.id, { lost: [], gained: [], [way]: heard }, here ? [here] : []);
      }

  // by the documents: a twin that `pre` left out of its scope is not made when it comes into view
  const madeOrGone = (ids: (p: ResolvedProject) => string[]) => { const [a, b] = [ids(pre), ids(after)]; return [...a.filter((x) => !b.includes(x)), ...b.filter((x) => !a.includes(x))]; };
  for (const id of madeOrGone((p) => p.doc.compositions.map((c) => c.id))) inComp(id).clips.clear();
  const seqMap = (p: ResolvedProject) => new Map<string, ResolvedSequence>(p.sequences.map((s) => [s.mediaRef.id, s]));
  const [seqOld, seqCur] = [seqMap(pre), seqMap(after)];
  for (const ref of madeOrGone((p) => p.doc.mediaLibrary.mediaRefs.map((r) => r.id))) if (seqOld.has(ref) || seqCur.has(ref)) inSeq(ref);
  const long = (c: { taus: readonly Tau[] } | undefined) => (c ? compLength(c.taus) : 0);
  return {
    heard: [
      ...[...seqs].map(([ref, { lost, gained, words }]): PlaceChange => {
        const [a, b] = [seqOld.get(ref), seqCur.get(ref)];
        return { sequence: sequenceLabel(must(a ?? b, "sequence")), length: [seqEnd(a), seqEnd(b)], ...(lost.length ? { lost } : {}), ...(gained.length ? { gained } : {}), ...(words ? { words } : {}) };
      }),
      ...[...comps].map(([id, c]): PlaceChange => ({ composition: nameOf(id), length: [long(old.get(id)), long(cur.get(id))], ...(c.clips.size ? { clips: [...c.clips.values()] } : {}), ...(c.words ? { words: c.words } : {}), ...(c.layers ? { layers: c.layers } : {}) })),
    ],
    also,
  };
}

/** The layers of music put in, taken off, or heard otherwise. One that only went along with the speech is not told of. */
function musicChanged(pre: ResolvedProject, after: ResolvedProject): string[] {
  const layersOf = (p: ResolvedProject, c: ResolvedComposition | undefined) => new Map((c ? musicLayers(p.doc, c) : []).map((l) => [l.id, l]));
  const at = (l: MusicLayer): string => `${formatTimeHundredths(l.start)}–${formatTimeHundredths(l.end)}`;
  return after.compositions.flatMap((c) => {
    const old = pre.compositions.find((x) => x.composition.id === c.composition.id), was = layersOf(pre, old), now = layersOf(after, c), along = c.duration - (old?.duration ?? 0);
    const says = [
      ...[...was.values()].flatMap((l) => (now.has(l.id) ? [] : [`music "${l.name}" at ${at(l)} taken off`])),
      ...[...now.values()].flatMap((l) => {
        const o = was.get(l.id);
        if (!o) return [`music "${l.name}" put in at ${at(l)}`];
        const by = l.start - o.start, stays = Math.abs(by) < 2e-3 || Math.abs(by - along) < 2e-3;
        const moved = !stays || Math.abs(l.duration - o.duration) > 1e-3 || Math.abs(l.offset - o.offset) > 1e-3, level = l.gain !== o.gain || JSON.stringify(l.line) !== JSON.stringify(o.line);
        return moved ? [`music "${l.name}" plays at ${at(l)}, not ${at(o)}${level ? ", at another level" : ""}`] : level ? [`music "${l.name}" at ${at(l)} has another level`] : [];
      }),
    ];
    return says.map((s) => `"${cname(c)}": ${s}`);
  });
}

/** What several writes did, one after the other: a place the next one changed again is told of once. */
export function together(all: readonly Did[]): Did {
  const heard: PlaceChange[] = [];
  for (const h of all.flatMap((d) => d.heard)) {
    const i = heard.findIndex((x) => x.composition === h.composition && x.sequence === h.sequence && Math.abs(x.length[1] - h.length[0]) < 1e-6);
    if (i < 0) { heard.push(h); continue; }
    const x = heard[i], both = <T>(a: T[] | undefined, b: T[] | undefined): T[] | undefined => (a || b ? [...(a ?? []), ...(b ?? [])] : undefined);
    heard[i] = JSON.parse(JSON.stringify({ ...x, length: [x.length[0], h.length[1]], clips: both(x.clips, h.clips), lost: both(x.lost, h.lost), gained: both(x.gained, h.gained), words: both(x.words, h.words), layers: both(x.layers, h.layers) })) as PlaceChange;
  }
  return { heard, also: all.flatMap((d) => d.also) };
}

/** Are its words other than they were? */
export const saysOther = (h: PlaceChange): boolean => !!h.words?.length || [h, ...(h.clips ?? [])].some((x) => [...(x.lost ?? []), ...(x.gained ?? [])].some((s) => s.words));
