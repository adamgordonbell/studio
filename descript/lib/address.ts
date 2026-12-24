/**
 * address.ts — from the name an edit carries to the one thing in the document it means.
 *
 *   in      a clip's id, or a track named by its recording or its speaker
 *   out     that clip on its timeline, or that track; else the reason there is not exactly one
 *   owns    what is ambiguous: an id two clips hold, a recording or a speaker two tracks hold
 *   not     where on it (lib/place.ts), nor what the edit does
 *
 * Two sequences can play one recording (lib/sequence-twins.ts), so neither a recording nor a speaker
 * is a track: a track scene's id is. A first match over either edits the wrong sequence without a word,
 * so nothing here takes the first of two.
 */
import { ALL_SCENES, documentScenes } from "./doc-scenes.js";
import { asTrackName, trackSaid, type TrackName, type TrackTarget } from "./id-types.js";
import { Refused } from "./refused.js";
import type { ResolvedProject, ResolvedTrack, Tau, Timeline } from "./types.js";

/** One list of clips: a composition's, or a track's in ONE sequence (the id is its track scene's). */
export type TimelineAddr = { on: "comp"; id: string } | { on: "track"; id: string };

/** Why an address means nothing here, or more than one thing. */
export interface Refusal {
  reason: string;
}

/** What an address resolved to, or an error that says `what` could not be done and why. */
export function found<T extends object>(what: string, r: T | Refusal): T {
  if ("reason" in r) throw new Refused(`${what}: ${r.reason}`);
  return r;
}

export interface ClipAt {
  addr: TimelineAddr;
  /** the timeline's name: a composition's, or a track scene's */
  name: string | undefined;
  timeline: Timeline;
  /** the timeline's clips, live; `tau` is `taus[index]` */
  taus: Tau[];
  index: number;
  tau: Tau;
}

/**
 * The clip an id names: one of a composition the project's scope takes in, or of a track.
 *
 * Refused if two clips have it, in scenes of any kind. A historic minting bug could duplicate ids, and
 * an edit to a duplicated one landed on the wrong copy and shifted a lane by 232 s.
 */
export function clipAt(project: ResolvedProject, tauId: string): ClipAt | Refusal {
  let at: ClipAt | undefined;
  let matches = 0;
  const inScope = new Set(project.compositions.map((c) => c.composition.id));
  for (const { kind, scene, taus } of documentScenes(project.doc, ALL_SCENES)) {
    for (const [index, tau] of taus.entries()) {
      if (tau.id !== tauId) continue;
      matches++;
      const on = kind === "track" ? "track" : kind === "composition" && inScope.has(scene.id) ? "comp" : undefined;
      if (on) at ??= { addr: { on, id: scene.id }, name: scene.name, timeline: scene.timeline, taus, index, tau };
    }
  }
  if (matches > 1) {
    return {
      reason:
        `tau id ${tauId} matches ${matches} taus — duplicate ids make edits land on the wrong copy. ` +
        `Run the doc-duplicate-id lint to locate them and cli/fix-dup-tau-ids.ts to repair.`,
    };
  }
  return at ?? { reason: `tau ${tauId} not found` };
}

/** The track whose scene this is; undefined for one the project's scope leaves out. */
export const trackOfScene = (project: ResolvedProject, sceneId: string): ResolvedTrack | undefined =>
  project.tracks.find((t) => t.scene.id === sceneId);

/** The speaker NAME for a track (lowercased), via its first speaker-bearing word. */
export function trackSpeakerName(project: ResolvedProject, track: ResolvedTrack): TrackName | null {
  const speakerId = track.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
  if (!speakerId) return null;
  const name = (project.voiceMap.byId.get(speakerId) ?? "").toString().toLowerCase();
  return name ? asTrackName(name) : null;
}

/** The one track a target means. A name is read as the rows carry it (`trackMeta`): the voice's, or
 *  `track<n>` for a voice with no name. */
export function resolveTrack(project: ResolvedProject, target: TrackTarget): ResolvedTrack | Refusal {
  const is = target.by === "mediaRef"
    ? (t: ResolvedTrack) => t.mediaRef.id === target.id
    : (t: ResolvedTrack, i: number) => (trackSpeakerName(project, t) ?? `track${i}`) === target.name;
  const tracks = project.tracks.filter(is);
  if (tracks.length === 1) return tracks[0];
  if (tracks.length === 0) {
    const out = target.by === "mediaRef" ? project.leftOut.find((x) => x.recording?.id === target.id) : undefined;
    return { reason: `track not found (${trackSaid(target)})${out ? `: ${out.reason}` : ""}` };
  }
  return {
    reason: `${tracks.length} tracks are "${trackSaid(target)}" (scenes ${tracks.map((t) => t.scene.id.slice(0, 8)).join(", ")}): ` +
      (target.by === "name" ? "name it by its recording, or " : "") + "work within one sequence (--sequence <name>)",
  };
}
