/**
 * editor-project.ts — what a command that works on the project the editor has loaded says when that is not
 * the one it was given, or when it was not given one.
 *
 *   in      the command as typed, the project it names, the one that is loaded
 *   out     the refusal, with the command as it should be typed
 *   owns    how a project is named in what these commands print
 *   not     whether they differ: the server says so (cli/fst/session.ts `elsewhere`)
 */
import { advice, namingProject, typedLine } from "./command-line.js";
import type { CommandName } from "./command-table.js";
import type { ProjectNamed } from "./fst/routes.js";

export const sayProject = ({ id, name }: ProjectNamed): string => (name ? `"${name}" ${id}` : id);

interface Typed { name: CommandName; argv: readonly string[] }

/** `begun`: something was already done for this command, in the project it named, when the editor changed. */
export function otherProject({ name, argv }: Typed, { asked, loaded }: { asked: ProjectNamed; loaded: ProjectNamed }, begun: boolean): string {
  if (begun) return `${name}: nothing more was done. The editor has loaded ${sayProject(loaded)} since this began in ${sayProject(asked)}; ${advice("revert", asked.id, { preview: true })} lists what was made there`;
  return [
    `${name}: nothing was done. The editor has another project loaded than the one named:`,
    `  named   ${sayProject(asked)}`,
    `  loaded  ${sayProject(loaded)}`,
    `If the loaded one is meant: ${typedLine(name, namingProject(argv, loaded.id))}`,
    `If not, it has to be loaded first, which changes the page of whoever has the editor open: ${advice("fst", asked.id)} (with a server running, pick it in the page)`,
  ].join("\n");
}

/** `loaded`: what the editor has, undefined when it did not answer. */
export function missingFlags({ name, argv }: Typed, missing: { project: boolean; comp: boolean }, loaded: (ProjectNamed & { compositions?: readonly string[] }) | undefined): string {
  const flags = [...(missing.project ? ["--project"] : []), ...(missing.comp ? ["--comp"] : [])].join(" and ");
  const says = `${name} needs ${flags}: nothing was done.`;
  if (!loaded) return `${says} No editor server answers to say what is loaded; ${advice("open", null)} says how to start one`;
  const { compositions: comps } = loaded;
  const list = missing.comp && comps ? `, with ${comps.length} composition${comps.length === 1 ? "" : "s"}:${comps.map((c) => `\n  ${c}`).join("")}` : "";
  const line = typedLine(name, [...(missing.project ? namingProject(argv, loaded.id) : argv), ...(missing.comp ? ["--comp", comps?.length === 1 ? comps[0] : "<composition>"] : [])]);
  return [
    `${says} The editor has ${sayProject(loaded)} loaded${list}`,
    `${missing.project ? "If that is the project you mean" : "The command"}: ${line}`,
    ...(missing.project ? [`Run ${advice("open", null)} first: it says what is loaded`] : []),
  ].join("\n");
}
