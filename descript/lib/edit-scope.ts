/**
 * edit-scope.ts — restrict an `edit` batch to the clips of ONE source (`--only <name>`).
 *
 * Why: in a narrated episode the narration and the interview tape are different sources, and you
 * may want `remove-fillers,silence` on the narration alone. Every op still PLANS as usual;
 * the batch is then filtered to edits on taus that play from the named source, and the rest are
 * dropped before anything is applied. So `--dry-run` shows the scoped batch exactly.
 *
 * `<name>` matches, case-insensitively:
 *   - a sequence by its label (`sequenceLabel`: "Narration", "Host and Guest"), whose clips play
 *     from its combined ref or its tracks' refs; or
 *   - a track by voice or scene name ("Host narration"), but only when that track is the ONLY
 *     track of its sequence. One speaker inside a multi-track sequence shares a source ref with
 *     the other speaker, so the clip alone can't tell them apart. That case is refused.
 *
 * Only per-clip edits (`replaceTau`) can be scoped. An op whose edits span clips or make
 * compositions isn't scoped, and edit-project refuses it under --only (see SCOPABLE_OPS).
 */

import type { ResolvedProject, ResolvedTrack } from "./types.js";
import type { Edit } from "./store/types.js";
import { sequenceLabel } from "./doc-helpers.js";
import { requireComposition } from "./pick-comp.js";

export interface EditScope {
  /** What the user typed, for messages. */
  name: string;
  /** What it resolved to ("sequence Narration" / "track Host narration"). */
  resolved: string;
  /** mediaRef ids a tau's audioSegment may point at to be in scope. */
  refIds: Set<string>;
}

/** Ops whose every edit is a self-contained per-clip `replaceTau`, so dropping one never strands another. */
export const SCOPABLE_OPS = new Set(["silence", "remove-fillers", "merge-contiguous"]);

export function resolveEditScope(project: ResolvedProject, name: string): EditScope {
  const q = name.trim().toLowerCase();
  const seq = project.sequences.find((s) => sequenceLabel(s).toLowerCase() === q);
  if (seq) {
    return {
      name,
      resolved: `sequence "${sequenceLabel(seq)}"`,
      refIds: new Set([seq.mediaRef.id, ...seq.tracks.map((t) => t.mediaRef.id)]),
    };
  }
  const voiceName = (t: ResolvedProject["tracks"][number]): string => {
    const sid = t.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
    const v = sid ? project.voiceMap.byId.get(sid) : undefined;
    return (v ? String(v) : "").toLowerCase();
  };
  const ownerOf = (track: ResolvedTrack) => project.sequences.find((s) => s.tracks.includes(track));
  const [track, ...others] = project.tracks.filter((t) => voiceName(t) === q || (t.scene.name ?? "").toLowerCase() === q);
  if (others.length > 0) {
    const labels = [track, ...others].map((t) => { const o = ownerOf(t); return `"${o ? sequenceLabel(o) : t.mediaRef.id.slice(0, 8)}"`; });
    throw new Error(`--only "${name}": ${labels.length} tracks have that name, in sequences ${labels.join(", ")}. Name the sequence instead.`);
  }
  if (track) {
    const owner = ownerOf(track);
    if (owner && owner.tracks.length > 1) {
      throw new Error(
        `--only "${name}": that track shares sequence "${sequenceLabel(owner)}" with ${owner.tracks.length - 1} other track(s), ` +
          `so its clips can't be told apart by source. Scope by a single-track sequence instead.`,
      );
    }
    return {
      name,
      resolved: `track "${name}"${owner ? ` (sequence "${sequenceLabel(owner)}")` : ""}`,
      refIds: new Set([track.mediaRef.id, ...(owner ? [owner.mediaRef.id] : [])]),
    };
  }
  const options = [
    ...project.sequences.map((s) => `sequence "${sequenceLabel(s)}"`),
    ...project.tracks.map((t) => `track "${voiceName(t) || t.scene.name || t.mediaRef.id.slice(0, 8)}"`),
  ];
  throw new Error(`--only "${name}" matches no sequence or track. Have: ${options.join(", ")}`);
}

/**
 * Keep the edits on in-scope taus of the composition. Throws on any edit that isn't a per-clip
 * `replaceTau`, or that names a tau the composition doesn't have, instead of guessing.
 */
export function scopeEdits(
  project: ResolvedProject,
  compositionName: string | undefined,
  edits: Edit[],
  scope: EditScope,
): { kept: Edit[]; dropped: number } {
  // Same pick as findComposition (lib/audio/), inlined: lib/ root doesn't import a concern dir.
  const comps = project.compositions;
  const comp = compositionName
    ? requireComposition(comps, compositionName).composition
    : [...comps].reverse().find((c) => c.composition.name !== "raw")?.composition;
  if (!comp) throw new Error("--only: no composition");
  const refOf = new Map<string, string | undefined>();
  for (const t of comp.timeline.superTau.taus) refOf.set(t.id, t.audioSegment?.mediaRefId);
  const kept: Edit[] = [];
  let dropped = 0;
  for (const e of edits) {
    if (e.type !== "replaceTau") throw new Error(`--only can't scope a "${e.type}" edit; run this op without --only`);
    if (!refOf.has(e.tauId)) throw new Error(`--only: edit names tau ${e.tauId}, which isn't in the composition`);
    const ref = refOf.get(e.tauId);
    if (ref && scope.refIds.has(ref)) kept.push(e);
    else dropped++;
  }
  return { kept, dropped };
}
