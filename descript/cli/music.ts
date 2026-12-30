#!/usr/bin/env tsx
/**
 * music.ts — the music that is under a composition: look at it, and change it. `descript beds` puts it there; this
 * works on what is there, however it came. DRY RUN unless --apply; `list` only reads.
 *
 *   descript music list   <project> --comp <name> [--json]
 *   descript music move   <project> --comp <name> --bed <bed> (--to <place> | --by <s> | --land <place>)
 *   descript music length <project> --comp <name> --bed <bed> (--bars <±n> | --by <±s>) [--edge start|end]
 *   descript music level  <project> --comp <name> --bed <bed> (--by <±dB> | --to <dB>) [--from <place> --until <place> [--ramp <s>]]
 *   descript music remove <project> --comp <name> (--bed <bed> | --all) [--spaces]
 *   descript music space  <project> --comp <name> --at <place> --seconds <s>
 *   descript music copy   <project> --comp <name> --into <composition> [--bed <bed>]
 *   descript music run    <project> --comp <name> <ops.json>
 *
 * <bed>    its handle from `list` (4 letters or more of it), which stays with it as it moves, or its number there.
 * <place>  a composition time (77.2, 1:17.2), word:<w>#<n> where the n-th <w> starts, end:<w>#<n> where it ends.
 *
 * move    --to is where the bed starts; --land is where its last note lands (`list` says whether that is known).
 * length  whole bars at one end, the end unless --edge start; the ending stays whole. Seconds only where the file's
 *         name has no tempo.
 * level   the whole bed; with --from and --until only that stretch of the volume line, with a ramp (0.3 s) outside it.
 *         A post is a bed turned up where the talk pauses: --from end:<w> --until word:<w>.
 * remove  --spaces closes the pauses it played over too, those of another bed excepted. The speech all stays.
 * space   sets the pause before a word, or the one that <place> is in: the clip is split there if it has to be, and
 *         all after it moves along. 0 closes it. A bed over it gets longer when that keeps it on its line.
 * copy    each bed goes on the same word in the other composition, with its spaces: the same word of the recording,
 *         or the one place where the five words from there are said. What has no such place is listed, not placed.
 * run     a list of these in order, as one undo: [{"do": "level", "bed": 1, "by": -3}, {"do": "space", "at":
 *         "word:so#2", "seconds": 1.5}]. The fields are the flags; --all is "bed": "all". If one cannot be done,
 *         none is.
 *
 * Every change is a row in History, all of a command one run: `descript revert <project> --run <id>`. Exit 3: some
 * of a copy, or of a level, could not be done. A project that is open in the editor is not saved behind it.
 * docs/music-beds.md has more.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { cname } from "../lib/pick-comp.js";
import { isMusicVerb, musicLines, musicListing, parseMusicOps, runMusicOps, type MusicOp } from "../lib/fst/music-ops.js";
import { rowOfStep } from "../lib/fst/record-edit.js";
import { Refused } from "../lib/refused.js";
import { editorHolding } from "./editor-or-direct.js";
import { EXIT, runMain } from "./exit.js";
import { asJson, commandFlags, FlagError, GATE_FLAGS, numFlag, orFlagExit } from "./flags.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { inputPath } from "./typed-path.js";

const USAGE = "Usage: descript music list|move|length|level|remove|space|copy|run <project> --comp <name> [flags] [--apply] [--json]   (descript help music)";
const FIELDS = ["bed", "to", "by", "land", "bars", "edge", "from", "until", "ramp", "at", "seconds", "into"] as const;

type Typed = Partial<Record<(typeof FIELDS)[number] | "all" | "spaces", string>>;
/** The operation the flags of a verb say, read by the same rules as one in a file. */
function typedOp(verb: string, options: Typed): MusicOp[] {
  const isNumber = (k: string): boolean => ["by", "bars", "ramp", "seconds"].includes(k) || (k === "to" && verb === "level");
  if (options.all !== undefined && options.bed !== undefined) throw new FlagError("--all and --bed: give one of them");
  const fields = FIELDS.flatMap((k) => (options[k] === undefined ? [] : [[k, isNumber(k) ? numFlag(options, k) : options[k]]]));
  const op: unknown = { do: verb, ...Object.fromEntries(fields), ...(options.all === undefined ? {} : { bed: "all" }), ...(options.spaces === undefined ? {} : { spaces: true }) };
  return readOps([op], "");
}
function readOps(raw: unknown, where: string): MusicOp[] {
  try {
    return parseMusicOps(raw);
  } catch (e) {
    const { message } = e as Error;
    throw new FlagError(where ? `${where}: ${message}` : message.replace(/^operation 1 \((\w+)\)/, "music $1"));
  }
}
function opsIn(file: string): MusicOp[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new FlagError(`${file}: ${(e as Error).message}`);
  }
  return readOps(raw, file);
}

export async function main(): Promise<void> {
  const { positional: [verb, input, file], options } = commandFlags("music", { values: ["comp", ...FIELDS], booleans: ["all", "spaces", "apply", "force", ...GATE_FLAGS] });
  if (!input || !(verb === "list" || verb === "run" || isMusicVerb(verb)) || (verb === "run") !== (file !== undefined)) {
    console.error(USAGE);
    process.exit(EXIT.error);
  }
  const ops = verb === "list" ? [] : orFlagExit(() => (verb === "run" ? opsIn(inputPath(file)) : typedOp(verb, options)));
  const apply = verb !== "list" && "apply" in options;
  const { jwt, projectId } = await resolveProjectId(input);
  const held = async (): Promise<void> => {
    if (apply && (await editorHolding(projectId))) throw new Refused("Nothing was saved: the editor has this project open, and a save behind it would block its page. Do it there in Music mode (b), or close it and run this again");
  };
  await held();
  const { store, project, projectInfo, target: { comp, steps } } = await openLive(jwt, projectId, {
    apply, force: "force" in options, share: true, gate: verb !== "list",
    resolve: (loaded, { name }) => {
      const found = cname(compositionOrExit(loaded.compositions, options.comp, name));
      const named = ops.map((op) => (op.do === "copy" ? { ...op, into: cname(compositionOrExit(loaded.compositions, op.into, name)) } : op));
      return { comp: found, steps: runMusicOps(loaded, found, named) };
    },
  });
  if (verb === "list") {
    const beds = musicListing(project, comp);
    store.discard(projectId);
    if (asJson()) process.stdout.write(`${JSON.stringify({ project: { id: projectId, name: projectInfo.name }, composition: comp, beds }, (_, v: unknown) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v))}\n`);
    else console.log(`\n"${comp}": ${beds.length} bed${beds.length === 1 ? "" : "s"}\n${musicLines(beds).join("\n")}`);
    return;
  }

  console.log(`\nOn "${comp}":`);
  for (const line of steps.flatMap((s) => s.did)) console.log(`   ${line}`);
  const notDone = steps.flatMap((s) => s.notDone), last = steps[steps.length - 1].after, same = last.doc === project.doc;
  if (notDone.length) console.log(`Not done:\n${notDone.map((l) => `   ${l}`).join("\n")}`);
  if (same && notDone.length) throw new Refused("\nNothing was changed: none of it could be done");
  await held();
  const saved = await finishLiveEdit({
    store, projectId, project: last, apply, way: "direct", note: { ops: ["music"] }, notDone,
    ...(same ? { nothing: "Nothing to change: it is so already." } : {}),
    history: steps.map(({ op, comp: on, pre, after }) => ({ op: `music ${op}`, comp: on, pre, rows: () => rowOfStep(pre, after, { op: `music ${op}`, comp: on }) })),
  });
  if (!saved) return;
  console.log(`\nURL: https://web.descript.com/${projectId}`);
  if (notDone.length) process.exitCode = EXIT.partial;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
