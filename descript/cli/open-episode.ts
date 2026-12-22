/**
 * cli/open-episode.ts — the episode a command's argument names, or its error and exit 2.
 * Relative paths are read from where the command was typed (STUDIO_CWD).
 */

import { dataTomlForProject, episodeNamed, findDataToml, loadEpisodePointers, type CompositionPointer, type EpisodePointers } from "../lib/episode/pointers.js";
import { compositionOrExit } from "./shared.js";

const cwd = () => process.env.STUDIO_CWD ?? process.cwd();

function orExit<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}

/** For a command that takes an episode: a folder, a data.toml, a number, or nothing (the
 *  nearest data.toml at or above). */
export const openEpisode = (arg: string | undefined): EpisodePointers => orExit(() => loadEpisodePointers(findDataToml(arg, cwd())));

/** For a command that takes a project or an episode: null means a project. */
export const openEpisodeIfNamed = (arg: string): EpisodePointers | null => orExit(() => episodeNamed(arg, cwd()));

/** The data.toml of the episode a project is being cut in, or null when no episode names it. One
 *  that may name it and is broken is an error: ask before anything is written. */
export const dataTomlOfProject = (projectId: string): string | null => orExit(() => dataTomlForProject(projectId));

/** The composition of an episode a command works on: the one `--composition` means, or its only
 *  one. A name that means none, or none given and not exactly one: its error and exit 2. */
export function episodeComposition(ptr: EpisodePointers, wanted: string | undefined): CompositionPointer {
  if (wanted) return compositionOrExit(ptr.compositions, wanted);
  if (ptr.compositions.length === 1) return ptr.compositions[0];
  const names = ptr.compositions.map((c) => c.name).join(", ");
  console.error(names ? `${ptr.dataToml} names ${ptr.compositions.length} compositions (${names}): pass --composition <name>` : `${ptr.dataToml} names no composition`);
  process.exit(2);
}
