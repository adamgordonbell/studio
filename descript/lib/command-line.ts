/**
 * command-line.ts — a `descript` command written out to be run as it is printed.
 *
 *   in      the command, its first argument, and what else it is given
 *   out     the line: the first argument its row wants, names quoted, and `--apply` where the row says
 *           nothing is saved without it
 *   owns    how a word is quoted, and what a line may not leave out
 *   not     which command to advise (the caller's), nor what a command takes (lib/command-table.ts)
 */
import { CONTRACTS, type CommandName, type ContractOf, type FirstArg, type NextOf } from "./command-table.js";

/** One word as a shell reads it back whole. */
const inQuotes = (s: string): string => (/["$`\\!]/.test(s) ? `'${s.replaceAll("'", `'\\''`)}'` : `"${s}"`);
const word = (s: string): string => (/^(?:[\w@%+=:,./~-]|<[\w ./|-]+>)+$/.test(s) ? s : inQuotes(s));

/** What stands for the project or the episode in a line made where it is not known: `fillIn` puts it in. */
export const PROJECT = "<project>";
export const EPISODE = "<episode>";
export const fillIn = (text: string, { project, episode }: { project?: string; episode?: string }): string =>
  text.replaceAll(PROJECT, project ? word(project) : PROJECT).replaceAll(EPISODE, episode ? word(episode) : EPISODE);

/** Flags that take a name: always quoted, as names have spaces. */
const NAMES: ReadonlySet<string> = new Set(["composition", "comp", "sequence", "speaker", "name"]);

/** The first argument of a command: what its row says, or null for one that takes none. */
type First<N extends CommandName> = ContractOf<N>["first"] extends infer F extends FirstArg ? (F extends "none" | "open-editor" ? null : string) : never;

export interface Rest {
  /** the words after the first argument */
  more?: readonly string[];
  /** its flags; `true` for one that takes no value */
  flags?: Readonly<Record<string, string | true | undefined>>;
  /** the line is to look, not to save */
  preview?: boolean;
}

/** The line that runs `name` on `first`. */
export function commandLine<N extends CommandName>(name: N, first: First<N>, { more = [], flags = {}, preview = false }: Rest = {}): string {
  const { saves, onlyWith } = CONTRACTS[name];
  const all = { ...flags, ...(!onlyWith && (preview ? saves === "saves-unless-dry-run" : saves === "needs-apply") ? { [preview ? "dry-run" : "apply"]: true as const } : {}) };
  return ["descript", name, ...(first === null ? [] : [word(first)]), ...more.map(word),
    ...Object.entries(all).flatMap(([f, v]) => (v === undefined ? [] : v === true ? [`--${f}`] : [`--${f}`, NAMES.has(f) && !v.startsWith("<") ? inQuotes(v) : word(v)]))].join(" ");
}

/** `commandLine` between backticks, as it stands in a sentence. */
export const advice = <N extends CommandName>(name: N, first: First<N>, rest?: Rest): string => `\`${commandLine(name, first, rest)}\``;

/** `advice` for what one command prints: only the commands its row says it may name next. */
export const adviceFrom = <F extends CommandName>(_from: F) => <N extends NextOf<F>>(name: N, first: First<N>, rest?: Rest): string => advice(name, first, rest);

/** A command and the words typed after it, as one line. */
export const typedLine = (name: CommandName, argv: readonly string[]): string => ["descript", name, ...argv.map(word)].join(" ");
