#!/usr/bin/env tsx
/**
 * plays.ts — what a composition plays between two times, or around a quote. Read-only; the project is
 * the one the editor has loaded, unsaved edits and all. `--project <id>` refuses any other; without it the
 * first line says which it is.
 *
 *   descript plays --comp <name> --from <comp time> --to <comp time> [--project <id>]
 *   descript plays --comp <name> --quote "<words>" [--from <t>] [--to <t>] [--project <id>]
 *
 * Each clip there: its id (what `edge --clip` and `edit-comp` take), when it is heard, its source, and
 * its words, none cut short. A quote is found by its words, whatever the punctuation; said at several
 * places it is refused and they are listed (exit 1). At most two minutes at a time: `descript pull` or
 * `dump` writes the whole.
 */
import { fileURLToPath } from "node:url";
import { heardIn, placeOf, playsBetween } from "../lib/plays.js";
import { formatTimeHundredths, parseTime } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";
import { commandFlags, flagAs, FlagError, orFlagExit } from "./flags.js";
import { compClips, compNamed, onProject } from "./fst-client.js";

const MOST = 120;
/** How much is shown either side of a quote. */
const AROUND = 2;

export async function main(): Promise<void> {
  const { options } = commandFlags("plays", { values: ["project", "comp", "from", "to", "quote"] });
  const [from, to] = orFlagExit(() => {
    const at = [flagAs(options, "from", (s) => parseTime(s)), flagAs(options, "to", (s) => parseTime(s))] as const;
    if (!options.quote && at[1] !== undefined && at[1] - (at[0] ?? 0) > MOST) throw new FlagError(`--to: at most ${MOST} s after --from`);
    return at;
  });
  if (!options.quote && (from === undefined || to === undefined || to <= from)) {
    console.error('Usage: descript plays --comp <name> (--from <comp time> --to <comp time> | --quote "<words>") [--project <id>]');
    process.exit(EXIT.error);
  }
  await onProject("plays", options, { comp: true });
  const comp = await compNamed(options.comp);
  const heard = heardIn((await compClips(comp)).project, comp);
  let [a, b] = [from ?? 0, to ?? Infinity];
  if (options.quote) {
    const at = placeOf(heard, options.quote, from, to);
    console.log(`“${options.quote}” plays at ${formatTimeHundredths(at.start)}–${formatTimeHundredths(at.end)} in "${comp}"`);
    [a, b] = [at.start - AROUND, at.end + AROUND];
  }
  const lines = playsBetween(heard, a, b);
  for (const l of lines) console.log(l);
  if (!lines.length) console.log(`nothing plays there in "${comp}"`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
