/**
 * sped-writes.ts — is a write to a clip played at another speed? The editor's gestures and rows keep off
 * those (lib/fst/sped-clips.ts); this is the same refusal for a write from anywhere.
 *
 * In: the request, the edits planned for it, the project they were planned on, and the composition the
 * write was made in. Out: yes or no. Pure.
 *
 * A clip is a track's or a composition's. A silence on a track also counts when a sped clip of the write's
 * composition plays that stretch. The sweeps are let through: they cut compositions only, over every clip
 * there is, and their cuts allow for a clip's speed.
 */
import { asSeq, type SeqT } from "../clock-types.js";
import { holdsSpan, renderedDuration } from "../coordinate-clock.js";
import { pickCompByName } from "../pick-comp.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject, ResolvedTrack, Tau } from "../types.js";
import { deriveViewSegments } from "./derive-segments.js";
import { resolveTrack } from "./edits.js";
import { spedInSource } from "./sped-clips.js";
import type { WriteRequest } from "./write-request.js";

const sped = (t: Tau): boolean => !!t.audioSegment?.mediaRefId && Math.abs((t.audioSegment.speed ?? 1) - 1) > 1e-6;

export function editsSpedClip(r: WriteRequest, edits: readonly Edit[], project: ResolvedProject, compName: string | undefined): boolean {
  if (r.kind === "undo" || r.kind === "redo" || r.kind === "revert") return false; // back to what was there
  if (r.kind === "remove-pool" || r.kind === "resolve-slivers" || (r.kind === "trim-silence" && r.gaps.scope === "all")) return false;
  const replaced = new Set(edits.flatMap((e) => (e.type === "replaceTau" ? [e.tauId] : [])));
  const lists = [...project.tracks.map((t) => t.scene.timeline.superTau.taus), ...project.compositions.map((c) => c.taus)];
  if (lists.some((taus) => taus.some((t) => replaced.has(t.id) && sped(t)))) return true;

  const heard = trackStretch(r, project);
  const comp = compName === undefined ? undefined : pickCompByName(project.compositions, compName);
  if (!heard || !comp) return false;
  return spedInSource(deriveViewSegments(comp, { threshold: 5 }), heard.seqRef).some(([a, b]) => a < heard.s1 && b > heard.s0);
}

/** The stretch of a sequence that a write to one of its tracks changes the sound of; null for any other write. */
function trackStretch(r: WriteRequest, project: ResolvedProject): { seqRef: string; s0: SeqT; s1: SeqT } | null {
  const spec = r.kind === "silence-range" ? r.range : r.kind === "edit" && (r.edit.op === "redact" || r.edit.op === "restore") ? r.edit : null;
  const track = spec && resolveTrack(project, spec.track);
  const seqRef = track && project.sequences.find((s) => s.tracks.some((t) => t.scene === track.scene))?.mediaRef.id;
  if (!spec || !track || !seqRef) return null;
  if ("op" in spec && spec.op === "redact" && spec.clock === "track") {
    const at = onSequence(track, spec.s0, spec.s1);
    return at && { seqRef, ...at };
  }
  return { seqRef, s0: asSeq(spec.s0), s1: asSeq(spec.s1) };
}

/** A span on a track's own clock, where its clip puts it in the sequence. */
function onSequence(track: ResolvedTrack, t0: number, t1: number): { s0: SeqT; s1: SeqT } | null {
  let at = 0;
  for (const { audioSegment: a } of track.scene.timeline.superTau.taus) {
    if (a && holdsSpan(a, t0, t1, 1e-6)) return { s0: asSeq(at + (t0 - a.offset) / (a.speed || 1)), s1: asSeq(at + (t1 - a.offset) / (a.speed || 1)) };
    at += renderedDuration(a);
  }
  return null;
}
