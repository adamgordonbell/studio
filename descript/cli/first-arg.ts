/**
 * cli/first-arg.ts — an episode typed where a command takes a project, and a project where it takes an
 * episode: which it is, and the line to type instead. Both are found on this machine
 * (lib/episode/pointers.ts); nothing here asks Descript.
 */
import { CONTRACTS, FIRST_ARG } from "../lib/command-table.js";
import { typedLine } from "../lib/command-line.js";
import { dataTomlForProject, episodeNamed, type EpisodePointers } from "../lib/episode/pointers.js";
import { parseProjectId } from "../lib/project-id.js";
import path from "node:path";
import { runningCommand } from "./flags.js";
import { callerDir } from "./typed-path.js";

/** The line as typed, with `right` where `wrong` was. */
function instead(wrong: string, right: string): string {
  const typed = runningCommand();
  return typed ? `: ${typedLine(typed.name, typed.argv.map((w) => (w === wrong ? right : w)))}` : ` ${right}`;
}

const orNull = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null; // a broken data.toml: whose it is cannot be said, and the caller has its own error to give
  }
};

/** Why `arg` named no episode, for a command that takes one. `why`: what looking for it said. */
export function noEpisode(arg: string | undefined, why: string): string {
  const typed = runningCommand(), id = arg && parseProjectId(arg);
  if (!arg || !typed) return why;
  if (!id) return `${why}\n${typed.name} takes ${FIRST_ARG.episode}`;
  const dataToml = orNull(() => dataTomlForProject(id));
  const says = `${typed.name} takes an episode, and ${arg} is a project.`;
  return dataToml ? `${says} Its episode is ${path.dirname(dataToml)}${instead(arg, path.dirname(dataToml))}` : `${says} No data.toml names it (looked under $FST_CHAIN_DIR): give the episode's folder, its data.toml or its number`;
}

/** Why `arg` is no project, when it is an episode (a path or a number that finds one) and the command
 *  takes a project; undefined for anything else, which may be part of a project's name. */
export function episodeForProject(arg: string): string | undefined {
  if (parseProjectId(arg) || !/^\d+$|^[.~]|\/|\.toml$/.test(arg)) return undefined;
  const episode: EpisodePointers | null = orNull(() => episodeNamed(arg, callerDir()));
  if (!episode) return undefined;
  const typed = runningCommand();
  return `${typed && CONTRACTS[typed.name].first !== "operation" ? `${typed.name} takes` : "What goes here is"} a project, and ${arg} is an episode. Its project is ${episode.projectId}${instead(arg, episode.projectId)}`;
}
