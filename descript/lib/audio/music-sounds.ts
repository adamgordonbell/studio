/**
 * music-sounds.ts — the notes in every recording the music of a project plays.
 *
 *   in      a project, and a way to its audio
 *   out     by recording, its notes; one that cannot be had is left out
 *   not     the measure or its cache (note-frames.ts), what is made of it (lib/fst/music-variety.ts)
 */
import { musicBeds } from "../fst/music-view.js";
import { noBars, type MusicSounds } from "../fst/music-variety.js";
import type { ResolvedProject } from "../types.js";
import type { AudioFetcher } from "./audio-energy.js";
import { notesOfFile, type NoteFrames } from "./note-frames.js";

/** The recordings whose bars can be told apart. */
export const musicRefs = (project: ResolvedProject): string[] => [
  ...new Set(project.compositions.flatMap((rc) => musicBeds(project.doc, rc).filter((b) => noBars(b) === null).flatMap((b) => b.layers.slice(0, b.line).map((l) => l.ref)))),
];

export async function musicSounds(project: ResolvedProject, fetcher: AudioFetcher, say: (line: string) => void = console.warn): Promise<MusicSounds> {
  const out = new Map<string, NoteFrames>();
  for (const ref of musicRefs(project)) {
    const media = project.mediaRefById.get(ref);
    if (!media?.assetGuid) continue;
    try {
      out.set(ref, await notesOfFile(await fetcher(media.assetGuid)));
    } catch (e) {
      say(`   music: ${media.displayName ?? ref.slice(0, 8)} could not be had, so its bars are not looked at: ${(e as Error).message}`);
    }
  }
  return out;
}
