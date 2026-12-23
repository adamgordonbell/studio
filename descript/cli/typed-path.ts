/**
 * cli/typed-path.ts — a path someone typed, as the file they meant.
 *
 * `cli.sh` changes to this package's folder before it runs a command and says in STUDIO_CWD where it was
 * typed. Read as it stands, a relative path is then looked for here, and an output lands among the
 * source. A command declares its file flags as `reads`, `writes` or `readLists` (cli/flags.ts), which
 * hands them over already resolved; a positional goes through these by hand.
 */
import fs from "node:fs";
import path from "node:path";

/** Where the command was typed. */
export const callerDir = (): string => process.env.STUDIO_CWD || process.cwd();

/** A file to write: where the command was typed. A slash at the end (a folder) stays. */
export const outputPath = (typed: string): string => path.resolve(callerDir(), typed) + (/.[\\/]$/.test(typed) ? path.sep : "");

/** A file to read: where the command was typed, else one that is only in this package's folder (the
 *  `test/fixtures/…` of the examples). One that is in neither is given as the first, for the error. */
export function inputPath(typed: string): string {
  const meant = outputPath(typed), here = path.resolve(typed);
  return meant !== here && !fs.existsSync(meant) && fs.existsSync(here) ? here : meant;
}

/** The same for files separated by commas. */
export const inputPaths = (typed: string): string =>
  typed.split(",").map((p) => p.trim()).filter(Boolean).map(inputPath).join(",");
