/**
 * cli/open-episode.ts — the episode a command's argument names, or its error and exit 2.
 * Relative paths are read from where the command was typed (STUDIO_CWD).
 */

import { episodeNamed, findDataToml, loadEpisodePointers, type EpisodePointers } from "../lib/episode/pointers.js";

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
