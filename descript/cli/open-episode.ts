/**
 * cli/open-episode.ts — the episode a command's argument names, or its error and exit 2.
 * Relative paths are read from where the command was typed (STUDIO_CWD).
 */

import path from "node:path";
import { dataTomlForProject, episodeNamed, findDataToml, loadEpisodePointers, type CompositionPointer, type EpisodePointers } from "../lib/episode/pointers.js";
import type { EpisodeSequences } from "../lib/build/speaker-route.js";
import { pickSequence } from "../lib/episode/sequence-markdown.js";
import type { ResolvedProject } from "../lib/types.js";
import { nowAbout } from "./flags.js";
import { noEpisode } from "./first-arg.js";
import { callerDir } from "./typed-path.js";
import { compositionOrExit } from "./shared.js";
import { EXIT } from "./exit.js";

function orExit<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(EXIT.error);
  }
}

/** The episode the command is about, which its advice names from here on. */
function about<E extends EpisodePointers | null>(ptr: E): E {
  if (ptr) nowAbout({ project: ptr.projectId, episode: ptr.episodeDir });
  return ptr;
}

/** For a command that takes an episode: a folder, a data.toml, a number, or nothing (the
 *  nearest data.toml at or above). */
export const openEpisode = (arg: string | undefined): EpisodePointers => {
  let dataToml: string;
  try {
    dataToml = findDataToml(arg, callerDir());
  } catch (e) {
    console.error(noEpisode(arg, (e as Error).message));
    process.exit(EXIT.error);
  }
  return about(orExit(() => loadEpisodePointers(dataToml)));
};

/** For a command that takes a project or an episode: null means a project. */
export const openEpisodeIfNamed = (arg: string): EpisodePointers | null => about(orExit(() => episodeNamed(arg, callerDir())));

/** The data.toml of the episode a project is being cut in, or null when no episode names it. One
 *  that may name it and is broken is an error: ask before anything is written. */
export function dataTomlOfProject(projectId: string): string | null {
  const dataToml = orExit(() => dataTomlForProject(projectId));
  if (dataToml) nowAbout({ episode: path.dirname(dataToml) });
  return dataToml;
}

/** The recordings of the episode a project is being cut in, for a command that is given the project:
 *  which sequence is the unlabelled one. Undefined when no episode names the project. */
export function sourcesOfProject(projectId: string): EpisodePointers["sources"] | undefined {
  const dataToml = dataTomlOfProject(projectId);
  return dataToml ? orExit(() => loadEpisodePointers(dataToml)).sources : undefined;
}

/** Where a build of the project looks for bare lines and for labelled ones: the sequences its episode
 *  names. Undefined when none names the project, or the project has not all of them (said). */
export function sequencesOfEpisode(project: ResolvedProject, projectId: string): EpisodeSequences | undefined {
  const sources = sourcesOfProject(projectId);
  if (!sources || sources.length < 2) return undefined;
  try {
    const refs = sources.map((s) => pickSequence(project, s.sequence).mediaRef.id);
    const unlabelled = refs.find((_, i) => sources[i].unlabelled);
    return { refs: new Set(refs), ...(unlabelled ? { unlabelled } : {}) };
  } catch (e) {
    console.warn(`   ${(e as Error).message}: every sequence of the project is searched`);
    return undefined;
  }
}

/** The composition of an episode a command works on: the one `--composition` means, or its only
 *  one. A name that means none, or none given and not exactly one: its error and exit 2. */
export function episodeComposition(ptr: EpisodePointers, wanted: string | undefined): CompositionPointer {
  if (wanted) return compositionOrExit(ptr.compositions, wanted);
  if (ptr.compositions.length === 1) return ptr.compositions[0];
  const names = ptr.compositions.map((c) => c.name).join(", ");
  console.error(names ? `${ptr.dataToml} names ${ptr.compositions.length} compositions (${names}): pass --composition <name>` : `${ptr.dataToml} names no composition`);
  process.exit(EXIT.error);
}

/** The episode the project is cut in: its data.toml, and the compositions with a draft; undefined when
 *  none names it. For a command that has already written: a broken one is said, and stops nothing. */
export function episodeOf(projectId: string): { dataToml: string; compositions: string[] } | undefined {
  try {
    const dataToml = dataTomlForProject(projectId);
    return dataToml ? { dataToml, compositions: loadEpisodePointers(dataToml).compositions.map((c) => c.name) } : undefined;
  } catch (e) {
    console.warn(`  (${(e as Error).message})`);
    return undefined;
  }
}
