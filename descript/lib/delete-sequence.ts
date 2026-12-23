/**
 * delete-sequence.ts — retire a sequence: the inverse of `addSequence` (lib/add-sequence.ts) and
 * of the app's CREATE_SEQUENCE.
 *
 * A sequence is (docs/document-format.md "The four layers"):
 *
 *   combined ref       `audio.trackSceneIds` set, filed in the "Sequences" folder — GOES
 *   combined transcript `transcriptVoiceoverRefId` = the combined ref, in the root media folder — GOES
 *   track scenes        the scenes the combined ref lists, each one sequence's cut of a recording — GOES
 *   recordings          the raw refs the track scenes play, their per-file transcripts, the
 *                       voices: shared with every other sequence over them — STAY, always
 *
 * Nothing else is touched. A sequence a composition (or pin, or any other clip) still plays is
 * refused, with the list: delete those first (`delete-composition`). The sequence is named
 * exactly — its label (case ignored) or its combined ref id — because a partial match is how
 * "adam and don" would find "adam and don fresh".
 *
 * `deleteSequence` checks its own work: every object other than the removed ones is byte-equal
 * to what an empty edit list leaves (`changed`), and no string anywhere in the remaining document
 * is an id of a removed object (`dangling`). The command refuses to save if either is non-empty.
 */

import type { DescriptDocument, ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";
import { asSeqRefId } from "./id-types.js";
import { applyEdits } from "./store/apply-edits.js";
import { docSequences, sequenceCiters, twinGroups, type SequenceCiter } from "./sequence-twins.js";
import { changedObjects, existingObjects } from "./add-sequence.js";

export interface DocSequenceInfo {
  refId: string;
  label: string;
  duration: number;
}

const refLabel = (r: { id: string; name?: string; displayName?: string } | undefined, transcriptName?: string): string =>
  (r as { name?: string } | undefined)?.name || r?.displayName || transcriptName || r?.id || "";

/** Every sequence in the document (combined refs with track scenes), labelled as `info` shows them. */
export function listDocSequences(doc: DescriptDocument): DocSequenceInfo[] {
  const refs = new Map(doc.mediaLibrary.mediaRefs.map((r) => [r.id, r]));
  return docSequences(doc).map((s) => {
    const r = refs.get(s.refId);
    const t = (doc.transcripts ?? []).find((x) => x.transcriptVoiceoverRefId === s.refId);
    return { refId: s.refId, label: refLabel(r, t?.name), duration: r?.audio?.duration ?? 0 };
  });
}

/** The one sequence `query` names EXACTLY: its label or combined-transcript name (case ignored),
 *  or its combined ref id. Throws on none (listing the sequences) and on several. */
export function findSequenceExact(doc: DescriptDocument, query: string): DocSequenceInfo {
  const q = query.trim().toLowerCase();
  const all = listDocSequences(doc);
  const names = (ss: DocSequenceInfo[]) => ss.map((s) => `"${s.label}" (${s.refId.slice(0, 8)})`).join(", ") || "(none)";
  const byId = all.filter((s) => s.refId.toLowerCase() === q);
  if (byId.length === 1) return byId[0];
  const transcriptName = (refId: string) => (doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId === refId).map((t) => (t.name ?? "").toLowerCase());
  const exact = all.filter((s) => s.label.toLowerCase() === q || transcriptName(s.refId).includes(q));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`"${query}" names ${exact.length} sequences: ${names(exact)}. Pass the combined ref id instead.`);
  const near = all.filter((s) => s.label.toLowerCase().includes(q));
  const hint = near.length > 0 ? ` (the name must match exactly; containing it: ${names(near)})` : "";
  throw new Error(`"${query}" names no sequence${hint}. Sequences: ${names(all)}`);
}

export interface RemovedScene {
  id: string;
  name: string;
  clips: number;
  /** the recordings its clips play */
  rawRefIds: string[];
}

export interface KeptRecording {
  id: string;
  name: string;
  /** the other sequences whose tracks play it (labels); empty = no sequence plays it afterwards */
  alsoIn: string[];
}

export interface DeleteSequencePlan {
  sequence: DocSequenceInfo;
  /** the combined ref itself */
  ref: { id: string; alignmentWords: number; alignmentSourceRuns: number };
  transcripts: Array<{ id: string; name: string }>;
  scenes: RemovedScene[];
  /** folder entries that name a removed object: "<root folder>/<path>: <id>" */
  folderEntries: string[];
  /** recordings the tracks play: never removed */
  recordings: KeptRecording[];
  /** what still plays the sequence: the command refuses while this is non-empty */
  citers: SequenceCiter[];
  /** the twin groups before (combined ref ids), for the report */
  twinsBefore: string[][];
  edit: Extract<Edit, { type: "deleteSequence" }>;
}

/** What deleting the sequence `query` names would remove and keep. Throws when `query` names no
 *  sequence or several; a sequence something still plays comes back with `citers` set. */
export function planDeleteSequence(project: ResolvedProject, query: string): DeleteSequencePlan {
  const doc = project.doc;
  const sequence = findSequenceExact(doc, query);
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === sequence.refId);
  if (!ref) throw new Error(`sequence "${sequence.label}": its media ref ${sequence.refId} is not in the project`);
  const sceneIds = ref.audio?.trackSceneIds ?? [];
  const sceneById = new Map((doc.sequenceScenes ?? []).map((s) => [s.id, s]));
  const scenes: RemovedScene[] = sceneIds.map((id) => {
    const s = sceneById.get(id);
    const taus = s?.timeline?.superTau?.taus ?? [];
    const raw = [...new Set(taus.map((t) => t.audioSegment?.mediaRefId).filter((x): x is string => !!x))];
    return { id, name: s?.name ?? "(missing scene)", clips: taus.length, rawRefIds: raw };
  });
  const transcripts = (doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId === sequence.refId).map((t) => ({ id: t.id, name: t.name ?? "" }));
  const gone = new Set<string>([sequence.refId, ...sceneIds, ...transcripts.map((t) => t.id)]);

  const folderEntries: string[] = [];
  const walk = (folder: unknown, path: string): void => {
    const f = folder as { name?: string; items?: unknown[] } | undefined;
    if (!f || !Array.isArray(f.items)) return;
    for (const it of f.items) {
      const id = typeof it === "string" ? it : (it as { id?: string })?.id;
      if (id && gone.has(id)) folderEntries.push(`${path}: ${id}`);
      else if (it && typeof it === "object") walk(it, `${path}/${(it as { name?: string }).name ?? id}`);
    }
  };
  const roots = { rootFolder: doc.rootFolder, rootCompositionFolder: doc.rootCompositionFolder, rootMediaFileFolder: doc.rootMediaFileFolder, rootSceneFolder: doc.rootSceneFolder, rootMediaFolder: doc.rootMediaFolder };
  for (const [name, f] of Object.entries(roots)) walk(f, name);

  const others = listDocSequences(doc).filter((s) => s.refId !== sequence.refId);
  const otherRaw = new Map(docSequences(doc).map((s) => [s.refId, s.rawRefIds]));
  const refs = new Map(doc.mediaLibrary.mediaRefs.map((r) => [r.id, r]));
  const rawIds = [...new Set(scenes.flatMap((s) => s.rawRefIds))];
  const recordings: KeptRecording[] = rawIds.map((id) => ({
    id,
    name: refs.get(id)?.displayName ?? id,
    alsoIn: others.filter((o) => otherRaw.get(o.refId)?.has(id)).map((o) => o.label),
  }));

  const alignment = ref.voiceover?.metadata?.alignment ?? [];
  const alignmentSource = (ref.voiceover?.metadata as { alignmentSource?: unknown[] } | undefined)?.alignmentSource ?? [];
  return {
    sequence,
    ref: { id: ref.id, alignmentWords: alignment.length, alignmentSourceRuns: alignmentSource.length },
    transcripts,
    scenes,
    folderEntries,
    recordings,
    citers: sequenceCiters(doc, sequence.refId),
    twinsBefore: twinGroups(doc),
    edit: { type: "deleteSequence", sequenceMediaRefId: asSeqRefId(sequence.refId) },
  };
}

export interface DeleteSequenceResult {
  project: ResolvedProject;
  /** objects other than the removed ones that the edit changed ("kind:id"): must be empty */
  changed: string[];
  /** places in the remaining document still naming a removed object's id: must be empty */
  dangling: string[];
  /** twin groups afterwards (combined ref ids) */
  twinsAfter: string[][];
}

/** Every uuid-shaped id inside the objects being removed — theirs and their parts' (clips,
 *  timelines, tracks). */
function idsWithin(objs: unknown[]): Set<string> {
  const ids = new Set<string>();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const walk = (o: unknown): void => {
    if (Array.isArray(o)) for (const x of o) walk(x);
    else if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) {
        if (k === "id" && typeof v === "string" && UUID.test(v)) ids.add(v);
        else walk(v);
      }
    }
  };
  walk(objs);
  return ids;
}

/** Paths in `doc` where a string value is one of `ids`. */
function findIds(doc: unknown, ids: Set<string>, limit = 20): string[] {
  const out: string[] = [];
  const walk = (o: unknown, path: string): void => {
    if (out.length >= limit) return;
    if (typeof o === "string") {
      if (ids.has(o)) out.push(`${path} = ${o}`);
    } else if (Array.isArray(o)) o.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, `${path}.${k}`);
  };
  walk(doc, "doc");
  return out;
}

/** Apply the plan's edit. Pure: `project` is not mutated. Throws when something still plays the
 *  sequence (the apply handler's own refusal).
 *
 *  `share` (pass it with a `store.load(…, { share: true })` project, as the command does): the
 *  edited document shares every untouched object with the loaded one, so the commit diff matches
 *  the survivors by reference and records only the removals. Without it the diff matches the
 *  media-ref array by position and rewrites each later ref field by field into the next one —
 *  the same end state, but a commit that touches the recordings' refs. */
export function deleteSequence(project: ResolvedProject, plan: DeleteSequencePlan, opts: { share?: boolean } = {}): DeleteSequenceResult {
  const doc = project.doc;
  const gone = new Set<string>([plan.ref.id, ...plan.scenes.map((s) => s.id), ...plan.transcripts.map((t) => t.id)]);
  const removed: unknown[] = [
    ...doc.mediaLibrary.mediaRefs.filter((r) => gone.has(r.id)),
    ...(doc.sequenceScenes ?? []).filter((s) => gone.has(s.id)),
    ...(doc.transcripts ?? []).filter((t) => gone.has(t.id)),
  ];
  const after = applyEdits(project, [plan.edit], { share: !!opts.share });
  // Measured against the project as ANY save leaves it (the start-card heal), so only this
  // edit's doing counts.
  const baseline = existingObjects(applyEdits(project, []).doc);
  for (const k of [...baseline.keys()]) if (gone.has(k.slice(k.indexOf(":") + 1))) baseline.delete(k);
  return {
    project: after,
    changed: changedObjects(baseline, after.doc),
    dangling: findIds(after.doc, idsWithin(removed)),
    twinsAfter: twinGroups(after.doc),
  };
}
