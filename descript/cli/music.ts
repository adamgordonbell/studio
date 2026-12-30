#!/usr/bin/env tsx
/**
 * music.ts — the music under a composition: put it there by bars and words, look at it, change it. The other verbs
 * work on what is there, however it came (`descript beds` lays it by the second). DRY RUN unless --apply; `list` only reads.
 *
 *   descript music add    <project> --comp <name> <score.json> [--replace]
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
 * list    each bed: its bars, level, volume line, where it lands, the pauses it plays over, how loud it is alone and under
 *         talk beside the voice, as heard, with what is too loud, too quiet or jumps, and how much it repeats itself:
 *         a letter for each bar, the same for bars that sound the same. The same bar more than 3 times running, or
 *         fewer than 5 different ones in some 16, is said with its place; fst lists it too. It needs the tempo in the
 *         file's name.
 * add     builds the beds of a score: which bars of a take play, which bar each line of the talk starts on, how far the
 *         music stands under the voice (the format is below). The pauses before those lines
 *         are opened or closed by the sound, not the word times; the table says what became of each. A bed of the
 *         same takes in that place is replaced; --replace also takes off other music there.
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
 * A score is bars and words; four beats to a bar, bar 0 is where the music starts, levels are dB:
 *
 *   { "bpm": 120, "take": "bass",
 *     "takes": { "bass": { "file": "/abs/bass.wav", "firstBeat": 0.12 },
 *                "end":  { "file": "/abs/end.wav", "gain": 2 }, "lead": "/abs/lead.wav" },
 *     "in": "end:kettle#1", "inGap": 0.4,
 *     "pieces": [ { "bar": 0, "bars": 4 }, { "bar": 8, "bars": 4, "gain": -3 },
 *                 { "take": "end", "bar": 0, "bars": 2, "toEnd": true } ],
 *     "over":   [ { "take": "lead", "bar": 4, "on": 2, "bars": 6, "level": -4, "fadeIn": 0.5 } ],
 *     "talk":   [ { "word": "word:so#1", "bar": 2 }, { "word": "word:then#2", "after": 1.2 } ],
 *     "next":   { "word": "word:today#1", "after": 4.6 },
 *     "level":  { "alone": -5.5, "under": -10.5, "quiet": 1.3, "ramp": 0.45 }, "match": true,
 *     "ring":   { "dieFrom": 0.9, "goneBy": 4.3 } }
 *
 *   bpm      of every take. Needed, with in and pieces.
 *   takes    recordings by name: a path, or { file, firstBeat, gain }. firstBeat: s into the file where its bar 0 is (0).
 *            A piece, or the bed, says "take": a name from here or an absolute path; the bed's is for the pieces without
 *            one. Any format ffmpeg reads. Each file is uploaded once, whole.
 *   in       where the music starts: a time, word:<w>#<n> (its first sound) or end:<w>#<n> (its last). inGap: s after it.
 *   pieces   one after the other: from bar "bar" of the take, "bars" long. "gain": dB beside the other pieces, on top of
 *            match. "on": the bar of the bed it starts on, to leave a silence before it. The last can be "toEnd": it plays its bars, its
 *            last note lands on the bar after them, and rings to the end of the file. ("bars" left out: it lands at
 *            once.) Without toEnd the music stops dead on that bar.
 *   match    true unless said: the takes of the bed are brought to the loudness of the first, by the bars of each that
 *            play. A take of which only the last note plays is left as it is. false: each as loud as its file. Bars unlike
 *            the rest of their take are named with a gain for them, and not changed.
 *   over     layers on top, a lead or a pad: from bar "bar" (0) of the take, coming in on bar "on" of the bed, for "bars"
 *            or "toEnd". "level": dB beside the pieces, as heard, however loud the files are (0). fadeIn, fadeOut: s. They
 *            go up, down and out with the bed, and move, level and remove take them along; length refuses such a bed.
 *   talk     lines in the order they are said, by their first word: its first sound goes on "bar" (2.5 is half a bar on),
 *            or "after" s from the last sound before it. The rest stays as it was spoken. A line that cannot be so early
 *            is refused, with the seconds it lacks.
 *   next     the first line after the music, the same way; "after" is from the last word to it. Leave it out where the
 *            music plays to the end: the composition is then made to last until the music is gone.
 *   level    beside the voice around the bed: "alone" where the talk is silent for "quiet" s or more, "under" the talk,
 *            going from one to the other in "ramp" s, down by the time the voice starts. Left out, it goes by the music:
 *            lib/fst/music-limits.ts.
 *   ring     s after the last note lands: it starts to fade, and is gone. Without it, it rings as the file does.
 *   beds     [ {...}, {...} ]: more beds, in order. What stands beside "beds" goes for each that does not say it itself.
 *
 *   The table: "pause before" is the silence before the line, now and as it was; "music dB" is beside the voice at that
 *   moment; "cut dB" is the sound just before and after a new cut, beside the voice (-40 or less is a silent place).
 *   Under it, how much each bed repeats itself, as `list` says it. It never stops a save.
 *   To send a piece: descript export-wav <project> --comp <name> --range word:so#1-end:done#1 --out /abs/sample.mp3
 *
 * Every change is a row in History, all of a command one run: `descript revert <project> --run <id>`. Exit 3: some
 * of a copy, or of a level, could not be done. A project that is open in the editor is not saved behind it.
 * docs/music-beds.md has more.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { musicLevels } from "../lib/audio/music-levels.js";
import { musicSounds } from "../lib/audio/music-sounds.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { cname } from "../lib/pick-comp.js";
import { isMusicVerb, musicLines, musicListing, parseMusicOps, runMusicOps, type MusicOp } from "../lib/fst/music-ops.js";
import { rowOfStep } from "../lib/fst/record-edit.js";
import { Refused } from "../lib/refused.js";
import { refuseWhereOpen } from "./any-editor.js";
import { EXIT, runMain } from "./exit.js";
import { asJson, commandFlags, FlagError, GATE_FLAGS, numFlag, orFlagExit } from "./flags.js";
import { finishLiveEdit } from "./live-edit.js";
import { addMusic, scoreIn } from "./music-add.js";
import { openLive } from "./open-live.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { inputPath } from "./typed-path.js";

const USAGE = "Usage: descript music add|list|move|length|level|remove|space|copy|run <project> --comp <name> [flags] [--apply] [--json]   (descript help music)";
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
  const { positional: [verb, input, file], options } = commandFlags("music", { values: ["comp", ...FIELDS], booleans: ["all", "spaces", "replace", "apply", "force", ...GATE_FLAGS] });
  const inFile = verb === "run" || verb === "add";
  if (!input || !(verb === "list" || inFile || isMusicVerb(verb)) || inFile !== (file !== undefined)) {
    console.error(USAGE);
    process.exit(EXIT.error);
  }
  const score = verb === "add" ? orFlagExit(() => scoreIn(inputPath(file))) : [];
  const ops = verb === "list" || verb === "add" ? [] : orFlagExit(() => (verb === "run" ? opsIn(inputPath(file)) : typedOp(verb, options)));
  const apply = verb !== "list" && "apply" in options;
  const { jwt, projectId } = await resolveProjectId(input);
  const held = async (): Promise<void> => {
    if (apply) await refuseWhereOpen(projectId, score.length ? "Close it there, or open another project in it, and run this again" : "Do it there in Music mode (b), or close it and run this again");
  };
  await held();
  if (score.length) return addMusic(jwt, projectId, score, { comp: options.comp, apply, force: "force" in options, replace: "replace" in options }, held);
  const { store, project, projectInfo, target: { comp, steps } } = await openLive(jwt, projectId, {
    apply, force: "force" in options, share: true, gate: verb !== "list",
    resolve: (loaded, { name }) => {
      const found = cname(compositionOrExit(loaded.compositions, options.comp, name));
      const named = ops.map((op) => (op.do === "copy" ? { ...op, into: cname(compositionOrExit(loaded.compositions, op.into, name)) } : op));
      return { comp: found, steps: runMusicOps(loaded, found, named) };
    },
  });
  if (verb === "list") {
    store.discard(projectId);
    const only = { ...project, compositions: project.compositions.filter((c) => cname(c) === comp) };
    const fetch = (g: string): Promise<string> => downloadMediaAudio(jwt, projectId, g), beds = musicListing(project, comp, await musicSounds(only, fetch), await musicLevels(only, fetch));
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
