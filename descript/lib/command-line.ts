/**
 * command-line.ts — a `descript` command written out to be run as it is printed.
 *
 *   in      the command, its first argument, and what else it is given
 *   out     the line: the first argument its row wants, or the `--project` it names to the editor, names
 *           quoted, and `--apply` where the row says nothing is saved without it
 *   owns    how a word is quoted, and what a line may not leave out
 *   not     which command to advise (the caller's), nor what a command takes (lib/command-table.ts)
 */
import { CONTRACTS, waitsForApply, type CommandName, type ContractOf, type FirstArg, type NextOf } from "./command-table.js";

/** One word as a shell reads it back whole. */
const inQuotes = (s: string): string => (/["$`\\!]/.test(s) ? `'${s.replaceAll("'", `'\\''`)}'` : `"${s}"`);
const word = (s: string): string => (/^(?:[\w@%+=:,./~-]|<[\w ./|+-]+>)+$/.test(s) ? s : inQuotes(s));

/** What stands for the project or the episode in a line made where it is not known: `fillIn` puts it in. */
export const PROJECT = "<project>";
export const EPISODE = "<episode>";
export const fillIn = (text: string, { project, episode }: { project?: string; episode?: string }): string =>
  text.replaceAll(PROJECT, project ? word(project) : PROJECT).replaceAll(EPISODE, episode ? word(episode) : EPISODE);

/** Flags that take a name: always quoted, as names have spaces. */
const NAMES: ReadonlySet<string> = new Set(["composition", "comp", "sequence", "speaker", "name"]);

/** The first argument of a command: what its row says, or null for one that takes none. For one that works on
 *  the project the editor has loaded: that project's id, which the line gives as `--project`.
 *  `open`, which says what is loaded, may do without. */
type First<N extends CommandName> = ContractOf<N>["first"] extends infer F extends FirstArg ? (F extends "none" ? null : string | (N extends "open" ? null : never)) : never;

export interface Rest {
  /** the words after the first argument */
  more?: readonly string[];
  /** flags as they are typed already, quotes and all */
  typed?: string;
  /** its flags; `true` for one that takes no value */
  flags?: Readonly<Record<string, string | true | undefined>>;
  /** the line is to look, not to save */
  preview?: boolean;
}

/** The line that runs `name` on `first`. */
export function commandLine<N extends CommandName>(name: N, first: First<N>, { more = [], typed, flags = {}, preview = false }: Rest = {}): string {
  const { onlyWith, first: takes, editorWith } = CONTRACTS[name];
  const saves = first !== null && waitsForApply(name, first) ? "needs-apply" : CONTRACTS[name].saves;
  const inEditor = takes === "open-editor" || (editorWith !== undefined && flags[editorWith] !== undefined);
  const all = { ...flags, ...(!onlyWith && (preview ? saves === "saves-unless-dry-run" : saves === "needs-apply") ? { [preview ? "dry-run" : "apply"]: true as const } : {}) };
  return ["descript", name, ...(first === null || inEditor ? [] : [word(first)]), ...more.map(word),
    ...(first !== null && inEditor ? ["--project", word(first)] : []), ...(typed ? [typed] : []),
    ...Object.entries(all).flatMap(([f, v]) => (v === undefined ? [] : v === true ? [`--${f}`] : [`--${f}`, NAMES.has(f) && !v.startsWith("<") ? inQuotes(v) : word(v)]))].join(" ");
}

/** `commandLine` between backticks, as it stands in a sentence. */
export const advice = <N extends CommandName>(name: N, first: First<N>, rest?: Rest): string => `\`${commandLine(name, first, rest)}\``;

/** `advice` for what one command prints: only the commands its row says it may name next. */
export const adviceFrom = <F extends CommandName>(_from: F) => <N extends NextOf<F>>(name: N, first: First<N>, rest?: Rest): string => advice(name, first, rest);

/** A command and the words typed after it, as one line. */
export const typedLine = (name: CommandName, argv: readonly string[]): string => ["descript", name, ...argv.map(word)].join(" ");

/** The words without `--project` and what it names. */
export const withoutProject = (argv: readonly string[]): string[] =>
  argv.filter((w, i) => w !== "--project" && !w.startsWith("--project=") && (argv[i - 1] !== "--project" || w.startsWith("--")));
/** The same words with `--project` naming this project, whatever it named before. */
export const namingProject = (argv: readonly string[], id: string): string[] => [...withoutProject(argv), "--project", id];
