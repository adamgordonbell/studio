/**
 * sequence-twins.ts — sequences that play the same recordings, and narrowing a project to one.
 *
 * `descript add-sequence` (and the app's own "duplicate sequence") makes a second sequence over
 * the recordings an existing one plays: fresh track scenes with the same names and speakers,
 * citing the same raw media refs. Two such sequences are TWINS. The track-level tools (spread,
 * redact, continuers, fillers, the track clocks, the crosstalk lints) key tracks by speaker
 * name and find "the" sequence by a raw ref, so over twins they would read both sequences'
 * tracks as peers, or the first one's instead of the one asked for.
 *
 * The choke point: a `SequenceScope` names the chosen sequences, and `resolveProject(doc,
 * { scope })` resolves the document as if every twin of a chosen sequence were not there — its
 * tracks, its combined ref and the compositions that play it are left out. `doc` stays the
 * whole document, so edits (addressed by id) apply to it as always, and `applyEdits` keeps the
 * scope on the project it returns. Code downstream keeps iterating `project.tracks`.
 *
 * Sequences that share no recording with a chosen one are untouched (a narration sequence beside
 * an interview, say). A project with no twins resolves exactly as it always did.
 *
 * Doc-level on purpose (it imports the scene walk and nothing else): `resolveProject` (lib/doc-helpers.ts) calls it, and
 * the FST client bundles both.
 */

import type { DescriptDocument, SequenceScope } from "./types.js";
import { eachCardLayer } from "./card-layers.js";
import { ALL_SCENES, documentScenes, type SceneKind } from "./doc-scenes.js";

/** A sequence as the raw document holds it: its combined ref, its track scenes, the raw
 *  recordings those scenes play. */
export interface DocSequence {
  refId: string;
  sceneIds: string[];
  rawRefIds: Set<string>;
}

export function docSequences(doc: DescriptDocument | undefined): DocSequence[] {
  // tolerant of a partial document (a hand-built test project may carry none)
  const scenes = new Map((doc?.sequenceScenes ?? []).map((s) => [s.id, s]));
  const out: DocSequence[] = [];
  for (const r of doc?.mediaLibrary?.mediaRefs ?? []) {
    const ids = r.audio?.trackSceneIds;
    if (!ids || ids.length === 0) continue;
    const raw = new Set<string>();
    for (const id of ids) {
      for (const t of scenes.get(id)?.timeline?.superTau?.taus ?? []) {
        const m = t.audioSegment?.mediaRefId;
        if (m) raw.add(m);
      }
    }
    out.push({ refId: r.id, sceneIds: [...ids], rawRefIds: raw });
  }
  return out;
}

/** Groups of two or more sequences that share a recording (transitively), by combined ref id,
 *  in document order. Empty for a project with no twins. */
export function twinGroups(doc: DescriptDocument | undefined): string[][] {
  const seqs = docSequences(doc);
  const parent = seqs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const byRaw = new Map<string, number>();
  seqs.forEach((s, i) => {
    for (const r of s.rawRefIds) {
      const j = byRaw.get(r);
      if (j === undefined) byRaw.set(r, i);
      else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, string[]>();
  seqs.forEach((s, i) => {
    const g = groups.get(find(i)) ?? [];
    g.push(s.refId);
    groups.set(find(i), g);
  });
  return [...groups.values()].filter((g) => g.length > 1);
}

/** What a scope leaves out of a document: every twin of a chosen sequence (combined ref ids)
 *  and those sequences' track scenes. A twin group with no chosen member is left whole. */
export function scopeDrops(doc: DescriptDocument, scope: SequenceScope | undefined): { seqRefIds: Set<string>; sceneIds: Set<string> } {
  const seqRefIds = new Set<string>();
  const sceneIds = new Set<string>();
  if (!scope) return { seqRefIds, sceneIds };
  const keep = new Set(scope.sequenceRefIds);
  for (const g of twinGroups(doc)) {
    if (!g.some((id) => keep.has(id))) continue;
    for (const id of g) if (!keep.has(id)) seqRefIds.add(id);
  }
  if (seqRefIds.size === 0) return { seqRefIds, sceneIds };
  const all = docSequences(doc);
  const kept = new Set(all.filter((s) => !seqRefIds.has(s.refId)).flatMap((s) => s.sceneIds));
  for (const s of all) if (seqRefIds.has(s.refId)) for (const id of s.sceneIds) if (!kept.has(id)) sceneIds.add(id);
  return { seqRefIds, sceneIds };
}

/** What a composition says about the sequence scope: the twins it plays (`scope`, undefined
 *  when the project has no twins), or why it can't tell (`problem`: it plays two twins, or none
 *  of a twin group). Doc-level, by the composition's exact name, for the FST editor, which
 *  re-scopes on every composition switch and must not resolve the whole project to do it. */
export function compositionScope(
  doc: DescriptDocument,
  compName: string,
): { scope?: SequenceScope; problem?: string } {
  const groups = twinGroups(doc);
  if (groups.length === 0) return {};
  const refs = new Map((doc.mediaLibrary?.mediaRefs ?? []).map((r) => [r.id, r]));
  const label = (id: string) => {
    const r = refs.get(id) as { name?: string; displayName?: string } | undefined;
    return `"${r?.name || r?.displayName || id.slice(0, 8)}"`;
  };
  const comp = (doc.compositions ?? []).find((c) => c.name === compName);
  const cited = new Set((comp?.timeline?.superTau?.taus ?? []).map((t) => t.audioSegment?.mediaRefId).filter((x): x is string => !!x));
  const chosen: string[] = [];
  const open: string[][] = [];
  for (const g of groups) {
    const plays = g.filter((id) => cited.has(id));
    if (plays.length > 1)
      return { problem: `composition "${compName}" plays ${plays.length} sequences over the same recordings (${plays.map(label).join(", ")}); a track-level edit can't act on both` };
    if (plays.length === 1) chosen.push(plays[0]);
    else open.push(g);
  }
  if (open.length > 0)
    return {
      scope: chosen.length ? { sequenceRefIds: chosen } : undefined,
      problem:
        `this project has sequences over the same recordings (${open.map((g) => g.map(label).join(", ")).join("; ")}) ` +
        `and composition "${compName}" plays none of them, so a track-level edit can't tell which one to act on`,
    };
  return { scope: { sequenceRefIds: chosen } };
}

/** Something in the document that uses a sequence: clips that play its combined ref, or card layers
 *  that show the picture of one of its tracks. */
export interface SequenceCiter {
  kind: "composition" | "pin" | "restorable scene" | "track scene" | "transcript";
  id: string;
  name: string;
  /** how many of its clips cite the ref */
  clips: number;
  /** how many card layers show one of its track scenes */
  cardLayers: number;
}

const CITER_KIND: Record<SceneKind, SequenceCiter["kind"]> = { composition: "composition", pin: "pin", restorable: "restorable scene", track: "track scene", transcript: "transcript" };

/** Every scene that plays the combined ref `refId` or shows one of its tracks, apart from the sequence's own parts (its
 *  combined transcripts, which voice the ref, and its track scenes, which never cite it). What
 *  `descript delete-sequence` refuses on. Doc-level like the rest of this file (the
 *  apply path calls it). */
export function sequenceCiters(doc: DescriptDocument, refId: string): SequenceCiter[] {
  const own = new Set<string>();
  for (const r of doc.mediaLibrary?.mediaRefs ?? []) if (r.id === refId) for (const id of r.audio?.trackSceneIds ?? []) own.add(id);
  const tracks = new Set(own);
  for (const t of doc.transcripts ?? []) if (t.transcriptVoiceoverRefId === refId) own.add(t.id);
  const out: SequenceCiter[] = [];
  for (const { kind, scene, taus } of documentScenes(doc, ALL_SCENES)) {
    if (own.has(scene.id)) continue;
    const clips = taus.filter((t) => t.audioSegment?.mediaRefId === refId).length;
    let cardLayers = 0;
    eachCardLayer(scene, "", (layer) => { if (layer.sequenceSceneId && tracks.has(layer.sequenceSceneId)) cardLayers++; });
    if (clips + cardLayers > 0) out.push({ kind: CITER_KIND[kind], id: scene.id, name: scene.name ?? "", clips, cardLayers });
  }
  return out;
}
