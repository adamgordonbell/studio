/**
 * track-meta.ts — a track's speaker, name and words, read off the document alone.
 *
 * Apart from resolve-energy.ts, which reads files, so that what only needs a track's name can be in the page.
 */
import { asTrackName, type TrackName } from "../id-types.js";
import type { ResolvedProject } from "../types.js";
import type { TrackEnergy } from "./resolve-energy.js";

/** Per-track metadata (speaker, name, word spans) without energy — shared by the
 *  sync (local-WAV) and async (download-capable) resolvers, and by the label
 *  producer (`cli/ensure-labels.ts`) which needs name+words per track. */
export function trackMeta(
  project: ResolvedProject,
  t: ResolvedProject["tracks"][number],
  idx: number,
): { speakerId: string; name: TrackName; words: TrackEnergy["words"] } | null {
  // The speaker is on the track's alignment words — read it there, so finding a track's NAME
  // doesn't pair its whole transcript (formattedWords; ~15k words a track on a long episode,
  // and the spread batch asks for the name several times per row).
  const speakerId =
    (t.alignment as { speaker?: { speakerId?: string } }[] | undefined)?.find((w) => w?.speaker?.speakerId)?.speaker?.speakerId ??
    t.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
  if (!speakerId) return null;
  const name = asTrackName(((project.voiceMap.byId.get(speakerId) as unknown as string) ?? `track${idx}`).toString().toLowerCase());
  const meta = { speakerId, name } as { speakerId: string; name: TrackName; words: TrackEnergy["words"] };
  let words: TrackEnergy["words"] | null = null;
  Object.defineProperty(meta, "words", {
    enumerable: true,
    get: () =>
      (words ??= t.formattedWords
        .filter((w) => w.startTime != null && w.endTime != null && w.endTime > w.startTime)
        .map((w) => ({ t: w.startTime, e: w.endTime, w: w.bare ?? "" })) // a track's own words: track time
        .sort((a, b) => a.t - b.t)),
  });
  return meta;
}
