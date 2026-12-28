/**
 * cli/flags.ts — how a command reads its command line. A command declares the flags it takes, once,
 * and asks `commandFlags` for them under its own name; the declaration has the flags its row
 * (lib/command-table.ts) says it saves by, or does not compile. Anything else that looks like a flag is an error naming the flag
 * and the nearest one the command has, exit 2, before the command reads or writes anything. (An
 * ignored typo is not harmless: many commands save unless --dry-run is given.)
 *
 *   --name value     a value flag; `--name=value` too. No value, or an empty one, is an error.
 *   --name           a boolean flag; read it as `"name" in options`
 *   --name file      a value flag that names a file (`reads`, `writes`, `readLists`): in `options` it is
 *                    absolute, from where the command was typed (cli/typed-path.ts)
 *   --name [value]   an optional-value flag: "" in `options` when the value is left out. It takes the
 *                    word after it, so a command that has one takes a name before it
 *
 * `options` is typed by the declaration, so reading `options.x` of a flag not declared does not compile.
 */
import { CONTRACTS, savesHow, waitsForApply, type CommandName, type ContractOf, type NamesProject } from "../lib/command-table.js";
import { fillIn, namingProject, typedLine } from "../lib/command-line.js";
import { parseProjectId } from "../lib/project-id.js";
import { inputPath, inputPaths, outputPath } from "./typed-path.js";

export interface FlagSpec {
  /** flags that take a value; one that names a file goes in one of the next three */
  readonly values?: readonly string[];
  /** a file or folder to read */
  readonly reads?: readonly string[];
  /** a file or folder to write */
  readonly writes?: readonly string[];
  /** files or folders to read, separated by commas */
  readonly readLists?: readonly string[];
  readonly booleans?: readonly string[];
  /** flags whose value may be left out; one is taken when the next word is not a flag */
  readonly optional?: readonly string[];
  /** another spelling → the flag it means; `options` holds it under the latter */
  readonly aliases?: Readonly<Record<string, string>>;
}

type NamesIn<L> = L extends readonly (infer N extends string)[] ? N : never;
export type Options<S extends FlagSpec> = { [K in NamesIn<S["values"]> | NamesIn<S["reads"]> | NamesIn<S["writes"]> | NamesIn<S["readLists"]> | NamesIn<S["booleans"]> | NamesIn<S["optional"]>]?: string };

/** Two spellings of one flag: a command that takes either takes both. */
const SPELLINGS: readonly (readonly [string, string])[] = [["seq", "sequence"], ["comp", "composition"]];

/** What every command that saves to a project takes: the return gate's own flags (`gateFlags`,
 *  cli/return-gate.ts), and `--json` for its receipt (cli/say-receipt.ts). */
export const GATE_FLAGS = ["no-return-gate", "full", "json"] as const;

/** Exit code of a command whose command line it cannot read. */
export const FLAG_EXIT = 2;

export class FlagError extends Error {
  override name = "FlagError";
}

/** Edits (a letter added, dropped, changed, or two swapped) between two words. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** The known flag a typed one was probably meant to be: the closest, when it is close. */
function nearest(typed: string, known: string[]): string | undefined {
  const far = Math.max(2, Math.floor(typed.length / 3));
  const near = (k: string) => (typed.length > 1 && k.startsWith(typed) ? 1 : distance(typed, k));
  const best = known.map((k) => [near(k), k] as const).sort((x, y) => x[0] - y[0])[0];
  return best && best[0] <= far && best[0] < typed.length ? best[1] : undefined;
}

/** Read a command line by its declaration. Throws FlagError. */
export function parseFlags<const S extends FlagSpec>(argv: readonly string[], spec: S): { positional: string[]; options: Options<S> } {
  const files = new Map([...(spec.reads ?? []).map((n) => [n, inputPath] as const), ...(spec.writes ?? []).map((n) => [n, outputPath] as const), ...(spec.readLists ?? []).map((n) => [n, inputPaths] as const)]);
  const values = new Set([...(spec.values ?? []), ...files.keys()]), optional = new Set(spec.optional), booleans = new Set(spec.booleans);
  const aliases = new Map(Object.entries(spec.aliases ?? {}));
  const takes = (name: string) => values.has(name) || optional.has(name) || booleans.has(name);
  for (const [a, b] of SPELLINGS) {
    if (takes(a)) aliases.set(b, a);
    else if (takes(b)) aliases.set(a, b);
  }
  const known = [...values, ...optional, ...booleans, ...aliases.keys()];
  const unknown = (word: string, name: string): FlagError => {
    const meant = nearest(name, known);
    const list = known.length ? `Flags: ${known.map((k) => `--${k}`).join(" ")}` : "This command takes no flags.";
    return new FlagError(`unknown flag ${word}${meant ? `: did you mean --${meant}?` : ""}\n${list}`);
  };

  const options: Record<string, string> = {};
  const positional: string[] = [];
  let taken: { flag: string; word: string } | undefined; // the first word an optional-value flag took
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (!word.startsWith("--")) {
      // one dash, or the long dash an editor makes of two: a flag that would pass for a name
      if (/^[-–—]+[a-z]/i.test(word)) throw unknown(word, word.replace(/^[-–—]+/, ""));
      positional.push(word);
      continue;
    }
    const eq = word.indexOf("=");
    const typed = word.slice(2, eq < 0 ? undefined : eq);
    let given = eq < 0 ? undefined : word.slice(eq + 1);
    const name = aliases.get(typed) ?? typed;
    if (booleans.has(name)) {
      if (given !== undefined) throw new FlagError(`--${typed} takes no value (got "${given}")`);
      options[name] = "true";
    } else if (values.has(name) || optional.has(name)) {
      if (given === undefined && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        given = argv[++i];
        if (optional.has(name)) taken ??= { flag: typed, word: given };
      }
      if (given === "" || (given === undefined && values.has(name))) throw new FlagError(`--${typed} needs a value`);
      options[name] = files.get(name)?.(given ?? "") ?? given ?? "";
    } else throw unknown(`--${typed}`, typed);
  }
  // Such a flag may stand without its value, so the word after it can have been meant for the command.
  if (taken && positional.length === 0) throw new FlagError(`--${taken.flag} took "${taken.word}" as its value, and nothing is left for the command: put --${taken.flag} last`);
  return { positional, options: options as Options<S> };
}

/** What `read` makes of a value flag's text, undefined when the flag was not given. What it throws
 *  becomes a FlagError naming the flag: `flagAs(options, "at", parseTime)`. */
export function flagAs<O extends Partial<Record<keyof O, string>>, T>(options: O, name: keyof O & string, read: (text: string) => T): T | undefined {
  const text = options[name];
  if (text === undefined || text === "") return undefined; // "" is an optional-value flag given bare
  try {
    return read(text);
  } catch (e) {
    const why = (e as Error).message;
    throw new FlagError(`--${name}: ${why}${why.includes(text) ? "" : ` (in "${text}")`}`);
  }
}

export interface NumberRule {
  min?: number;
  max?: number;
  /** more than this, the bound itself refused */
  above?: number;
  /** a whole number */
  int?: boolean;
}

/** Read a number that is the whole of `text` ("5 ms" and "abc" are not one) and inside `rule`. Throws. */
export function readNumber(text: string, rule: NumberRule = {}): number {
  const n = /^[-+]?(\d+\.?\d*|\.\d+)$/.test(text.trim()) ? Number(text) : NaN;
  const { min, max, above, int } = rule;
  if (Number.isFinite(n) && (min === undefined || n >= min) && (max === undefined || n <= max) && (above === undefined || n > above) && (!int || Number.isInteger(n))) return n;
  const bounds = [...(above === undefined ? [] : [`above ${above}`]), ...(min === undefined ? [] : [`${min} or more`]), ...(max === undefined ? [] : [`${max} or less`])];
  throw new Error(`wants ${int ? "a whole number" : "a number"}${bounds.length ? `, ${bounds.join(" and ")}` : ""}; got "${text}"`);
}

/** A number flag, undefined when it was not given. Throws FlagError on anything `rule` does not
 *  allow: a NaN let through compares false with everything, which reads as "no limit". */
export const numFlag = <O extends Partial<Record<keyof O, string>>>(options: O, name: keyof O & string, rule?: NumberRule): number | undefined =>
  flagAs(options, name, (text) => readNumber(text, rule));

/** What `read` reads off the command line; one it cannot read is printed and exits 2. */
export function orFlagExit<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (!(e instanceof FlagError)) throw e;
    console.error(e.message);
    process.exit(FLAG_EXIT);
  }
}

/** What the command line said of `--json`: whether it is there, and whether what it asks for is the
 *  receipt of a save, which then has stdout to itself (cli/say-receipt.ts). */
let json: "no" | "yes" | "receipt" = "no";
export const asJson = (): boolean => json !== "no";
export const receiptOnly = (): boolean => json === "receipt";

/** The command being run and the words after it, as typed; undefined in a program that is no command. */
let running: { name: CommandName; argv: readonly string[] } | undefined;
export const runningCommand = (): typeof running => running;

/** The project and the episode (its folder) the command turned out to be about, for advice written where
 *  neither is known (lib/command-line.ts). */
let about: { project?: string; episode?: string } = {};
export const nowAbout = (of: typeof about): void => void Object.assign(about, of);
export const filledIn = (text: string): string => fillIn(text, about);

type SavingFlags = { "saves-unless-dry-run": "dry-run"; "needs-apply": "apply"; "read-only": never; "saves-at-once": never };
/** `unknown` when a command that works on the project the editor has loaded takes the flag that names it. */
type NamesIt<N extends CommandName, S extends FlagSpec> = ContractOf<N> extends { readonly project: NamesProject } ? ("project" extends NamesIn<S["values"]> ? unknown : { "its row in lib/command-table.ts wants": "project" }) : unknown;
type Declared<S extends FlagSpec> = NamesIn<S["booleans"]>;
type Wanted<N extends CommandName> = SavingFlags[ContractOf<N>["saves"]] | (ContractOf<N> extends { readonly applyFor: readonly string[] } ? "apply" : never) | (4 extends ContractOf<N>["exits"][number] ? (typeof GATE_FLAGS)[0] : never);
/** `unknown` when a declaration has the saving flag its row says, no other one, the return gate's flags where
 *  the gate can end it, and the flag that names the project where its row says it does; else a type nothing is, which names the flags that are wrong. */
export type Agrees<N extends CommandName, S extends FlagSpec> = NamesIt<N, S> & Saving<N, S>;
type Saving<N extends CommandName, S extends FlagSpec> =
  [Exclude<Wanted<N>, Declared<S>>] extends [never]
    ? [Exclude<Extract<Declared<S>, "apply" | "dry-run" | (typeof GATE_FLAGS)[0]>, Wanted<N>>] extends [never] ? unknown : { "its row in lib/command-table.ts does not have": Exclude<Extract<Declared<S>, "apply" | "dry-run" | (typeof GATE_FLAGS)[0]>, Wanted<N>> }
    : { "its row in lib/command-table.ts wants": Exclude<Wanted<N>, Declared<S>> };

/** `--apply` or `--dry-run` typed at a command that has the other way of saving, or none: which way it
 *  has, and the line to type. Where leaving the flag out would save what was only to be looked at, no line. */
function wrongSaving(name: CommandName, argv: readonly string[], spec: FlagSpec): FlagError | undefined {
  // a command that takes --apply for some of its operations takes it for those only
  const has = (f: "apply" | "dry-run") => !!spec.booleans?.includes(f) && (f === "dry-run" || !CONTRACTS[name].applyFor || argv.some((w) => waitsForApply(name, w)));
  const typed = (["apply", "dry-run"] as const).find((f) => argv.includes(`--${f}`) && !has(f));
  if (!typed) return undefined;
  const row = CONTRACTS[name], says = `${name} ${savesHow(row)}.`;
  const wouldSave = row.saves === "saves-at-once" && (!row.onlyWith || row.onlyWith.some((f) => argv.includes(`--${f}`)));
  if (typed === "dry-run" && wouldSave) return new FlagError(`${says} Nothing was done`);
  const drop = typed === "dry-run" ? ["--dry-run", "--apply"] : ["--apply"]; // what is typed to look stays a look
  return new FlagError(`${says} Leave out --${typed}: ${typedLine(name, argv.filter((w) => !drop.includes(w)))}`);
}

/** A project typed as the first word of a command that takes it as `--project`. */
function projectForEditor(name: CommandName, argv: readonly string[], positional: readonly string[]): FlagError | undefined {
  const id = CONTRACTS[name].first === "open-editor" ? positional.map(parseProjectId).find((p) => p !== null) : undefined;
  return id ? new FlagError(`${name} takes its project as --project. Nothing was done: ${typedLine(name, namingProject(argv.filter((w) => parseProjectId(w) !== id), id))}`) : undefined;
}

/** A command's own command line, read by its declaration, or exit 2. */
export const commandFlags = <N extends CommandName, const S extends FlagSpec>(name: N, spec: S & Agrees<N, S>, argv: readonly string[] = process.argv.slice(2)): { positional: string[]; options: Options<S> } => {
  running = { name, argv };
  about = {};
  return orFlagExit(() => {
    const wrong = wrongSaving(name, argv, spec);
    if (wrong) throw wrong;
    const read = programFlags(spec, argv);
    const project = projectForEditor(name, argv, read.positional);
    if (project) throw project;
    return read;
  });
};

/** The command line of a program that is not one of `descript`'s commands, or exit 2. */
export const programFlags = <const S extends FlagSpec>(spec: S, argv: readonly string[] = process.argv.slice(2)): { positional: string[]; options: Options<S> } => {
  const read = orFlagExit(() => parseFlags(argv, spec));
  json = !("json" in read.options) ? "no" : spec.booleans?.includes(GATE_FLAGS[0]) ? "receipt" : "yes";
  return read;
};

/** `--speakers host:Host,guest:Guest` as the name in the text (lowercased) → the name it stands for.
 *  Throws FlagError on a piece that is not one pair: dropped, its lines would go to no one, silently. */
export function speakerPairs(options: { speakers?: string }): Map<string, string> {
  const read = (text: string) => new Map(text.split(",").filter((p) => p.trim()).map((piece): [string, string] => {
    const [from, to, ...more] = piece.split(":").map((x) => x.trim());
    if (!from || !to || more.length) throw new Error(`"${piece.trim()}" is not <name in the text>:<name>`);
    return [from.toLowerCase(), to];
  }));
  return flagAs(options, "speakers", read) ?? new Map<string, string>();
}
