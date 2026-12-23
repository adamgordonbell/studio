/**
 * library.ts — the edits that add or remove media and sequences whole.
 *
 *   in      the objects to register, or the sequence to remove
 *   out     them in their lists and folders, or none of them anywhere
 *   owns    which folder names what; refusing to remove what something still plays
 *   not     making the objects (lib/media-ref.ts, lib/add-sequence.ts)
 */
import { invalidateAlignment } from "../../doc-helpers.js";
import { sequenceCiters } from "../../sequence-twins.js";
import type { Handler } from "../apply-context.js";

/** Register a media file (+ its per-file transcript scene) as given — see the Edit's doc — but for
 *  an id some other object has (a clip's, say), which is replaced.
 *  The payload is copied, never aliased, so the edit object stays reusable. Re-resolves: the new
 *  ref must be visible to the edits that follow it in the batch (`mediaRefById`). */
export const addMediaRef: Handler<"addMediaRef"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const id = edit.mediaRef.id;
  if (ids.has(id)) throw new Error(`addMediaRef: mediaRef ${id} already exists`);
  if (edit.transcript && ids.has(edit.transcript.id)) throw new Error(`addMediaRef: transcript ${edit.transcript.id} already exists`);
  const { mediaRef, transcript } = JSON.parse(JSON.stringify({ mediaRef: edit.mediaRef, transcript: edit.transcript })) as Pick<typeof edit, "mediaRef" | "transcript">;
  ids.adopt({ mediaLibrary: { mediaRefs: [mediaRef] }, transcripts: transcript ? [transcript] : [] });
  doc.mediaLibrary.mediaRefs.push(mediaRef);
  const fileFolder = doc.rootMediaFileFolder as { items?: unknown[] } | undefined;
  if (fileFolder) (fileFolder.items ??= []).push({ id, type: "media_reference" });
  if (transcript) {
    const t = transcript;
    if (t.transcriptVoiceoverRefId !== id) throw new Error(`addMediaRef: transcript ${t.id} points at ${t.transcriptVoiceoverRefId}, not ${id}`);
    (doc.transcripts ??= []).push(t);
    const mediaFolder = doc.rootMediaFolder as { items?: unknown[] } | undefined;
    if (mediaFolder) (mediaFolder.items ??= []).push(t.id);
  }
  ctx.stale();
};

/** Register a new sequence (track scenes, combined ref, combined transcript) as given — see the
 *  Edit's doc — but for an id some other object has (a clip's, say), which is replaced. The payload is copied, never aliased. Re-resolves: the following
 *  `rebuildSequenceAlignment` must find the new sequence. */
export const addSequence: Handler<"addSequence"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  for (const id of [...edit.scenes.map((s) => s.id), edit.mediaRef.id, edit.transcript.id]) {
    if (ids.has(id)) throw new Error(`addSequence: id ${id} already exists`);
  }
  const refIds = new Set(doc.mediaLibrary.mediaRefs.map((r) => r.id));
  for (const s of edit.scenes) {
    for (const t of s.timeline.superTau.taus) {
      const m = t.audioSegment?.mediaRefId;
      if (m && !refIds.has(m)) throw new Error(`addSequence: track "${s.name ?? s.id}" plays media ref ${m}, which is not in the library`);
    }
  }
  if (edit.transcript.transcriptVoiceoverRefId !== edit.mediaRef.id) {
    throw new Error(`addSequence: transcript ${edit.transcript.id} points at ${edit.transcript.transcriptVoiceoverRefId}, not ${edit.mediaRef.id}`);
  }
  const { scenes, mediaRef, transcript } = JSON.parse(JSON.stringify({ scenes: edit.scenes, mediaRef: edit.mediaRef, transcript: edit.transcript })) as Pick<typeof edit, "scenes" | "mediaRef" | "transcript">;
  ids.adopt({ sequenceScenes: scenes, mediaLibrary: { mediaRefs: [mediaRef] }, transcripts: [transcript] });
  (doc.sequenceScenes ??= []).push(...scenes);
  doc.mediaLibrary.mediaRefs.push(mediaRef);
  (doc.transcripts ??= []).push(transcript);
  // The combined ref goes in the "Sequences" folder of the media-file folder (made first in the
  // list when the project has none), the combined transcript in the root media folder.
  const fileFolder = doc.rootMediaFileFolder as { items?: Array<{ id?: string; items?: unknown[] }> } | undefined;
  if (fileFolder) {
    const items = (fileFolder.items ??= []);
    const seqFolder = items.find((it) => it.id === "sequences" && Array.isArray(it.items))?.items;
    const entry = { id: edit.mediaRef.id, type: "media_reference" };
    if (seqFolder) seqFolder.push(entry);
    else items.unshift({ id: "sequences", name: "Sequences", items: [entry], type: "folder" } as { id: string; items: unknown[] });
  }
  const mediaFolder = doc.rootMediaFolder as { items?: unknown[] } | undefined;
  if (mediaFolder) (mediaFolder.items ??= []).push(edit.transcript.id);
  ctx.stale();
};

/** Remove a sequence — the objects `addSequence` registers, and their folder entries — see
 *  the Edit's doc. Refuses (nothing changed) when the ref is not a sequence's combined ref,
 *  something else still plays it, or another sequence shares one of its track scenes. Immer-safe:
 *  arrays are reassigned, never spliced. */
export const deleteSequence: Handler<"deleteSequence"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const refId = edit.sequenceMediaRefId as string;
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === refId);
  const sceneIds = ref?.audio?.trackSceneIds ?? [];
  if (!ref || sceneIds.length === 0) throw new Error(`deleteSequence: ${refId} is not a sequence's combined media ref`);
  const own = new Set<string>(sceneIds);
  for (const r of doc.mediaLibrary.mediaRefs) {
    if (r.id === refId) continue;
    const shared = (r.audio?.trackSceneIds ?? []).filter((id) => own.has(id));
    if (shared.length > 0) throw new Error(`deleteSequence: sequence ${r.id} also lists track scene(s) ${shared.join(", ")}`);
  }
  const citers = sequenceCiters(doc, refId);
  if (citers.length > 0) {
    throw new Error(`deleteSequence: still used by ${citers.map((c) => `${c.kind} "${c.name || c.id}"`).join(", ")}`);
  }
  const transcriptIds = new Set((doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId === refId).map((t) => t.id));
  const gone = new Set<string>([refId, ...own, ...transcriptIds]);
  doc.mediaLibrary.mediaRefs = doc.mediaLibrary.mediaRefs.filter((r) => r.id !== refId);
  doc.sequenceScenes = (doc.sequenceScenes ?? []).filter((s) => !own.has(s.id));
  doc.transcripts = (doc.transcripts ?? []).filter((t) => !transcriptIds.has(t.id));
  // Folder entries: the combined ref sits in "Sequences" (rootMediaFileFolder), the transcript in
  // rootMediaFolder (a bare id string there). Every root folder is swept, nested folders included,
  // so no entry is left naming a removed object. Folders themselves stay, even when emptied.
  const prune = (folder: unknown): void => {
    const f = folder as { items?: unknown[] } | undefined;
    if (!f || !Array.isArray(f.items)) return;
    f.items = f.items.filter((it) => !gone.has(typeof it === "string" ? it : (it as { id?: string })?.id ?? ""));
    for (const it of f.items) if (it && typeof it === "object") prune(it);
  };
  for (const root of [doc.rootFolder, doc.rootCompositionFolder, doc.rootMediaFileFolder, doc.rootSceneFolder, doc.rootMediaFolder]) prune(root);
  ids.reread();
  invalidateAlignment(doc);
  ctx.stale();
};
