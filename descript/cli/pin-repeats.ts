/**
 * pin-repeats.ts — Give each line of a draft that is said again right after itself a `{@t}` naming the last take.
 *
 * Usage:
 *   descript pins [<episode folder> | <data.toml> | <episode number>] [--composition <name>] [--dry-run]
 *
 * For a recording with retakes, before the build (or the apply) that uses it. With no `{@t}` a line
 * plays the take closest to the lines around it; whoever records a script says a line, says it again,
 * and means the last. This finds each such run (lib/build/repeats.ts: 3 words or more, said again
 * within 6 s, and the lines around do not say which take) in every source, and writes the last take's time onto the line, where it can be changed
 * (`descript pin <draft> <line> <time>`). A `{@t}` with no take near it, because the line was recorded
 * again, is chosen anew. Every other line stays as written, so a second run writes nothing.
 *
 * Every draft data.toml names that is cut from the sequences' transcripts, or the one of --composition.
 * It needs each transcript in step with its sequence (`descript sync`). Writes only the drafts:
 * read-only on Descript. For a composition that is there already, it says which of the lines it
 * pinned the composition plays from another take.
 *
 * Exit code 0, or 1 when a `{@t}` that names no take could not be chosen anew, 2 when it could not look.
 */

import { adviceFrom } from "../lib/command-line.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { episodeComposition, openEpisode } from "./open-episode.js";
import { formatAnchor } from "../lib/build/draft-lines.js";
import { takeTimes } from "../lib/build/repeats.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { pullComposition, sourceTexts } from "../lib/episode/comp-plays.js";
import { cutFromSources } from "../lib/episode/pointers.js";
import { pinRepeats, type RepeatPins } from "../lib/episode/pin-repeats.js";
import { readTape } from "../lib/episode/tape.js";
import { formatTimeHundredths } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";

const clip = (s: string) => (s.length > 90 ? `${s.slice(0, 90)}…` : s);

/** What was done to a draft, a line each. */
export function pinsReport({ pins, stale }: Pick<RepeatPins, "pins" | "stale">): string[] {
  const now = (n: RepeatPins["stale"][number]["now"]) =>
    "pin" in n ? `now {@${formatAnchor(n.pin)}}, the last take`
    : "at" in n ? `taken off: the line is placed at ${formatTimeHundredths(n.at)} without one`
    : `left as it is, choose one: ${n.why}`;
  return [
    ...pins.map((p) => `  line ${p.line}: {@${formatAnchor(p.takes[p.takes.length - 1].start)}} "${clip(p.text)}" (said at ${takeTimes(p.takes)})`),
    ...stale.map((s) => `  line ${s.line}: {@${formatAnchor(s.was)}} is near no take of "${clip(s.text)}": ${now(s.now)}`),
  ];
}

async function main() {
  const { positional, options } = commandFlags("pins", { values: ["composition"], booleans: ["dry-run"] });
  const ptr = openEpisode(positional[0]);
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  const pairs = options.composition ? [episodeComposition(ptr, options.composition)] : ptr.compositions;
  const drafts = pairs.filter((c) => cutFromSources(ptr, c) && fs.existsSync(c.draft));
  const sources = sourceTexts(ptr);
  if (!sources || !drafts.length) {
    console.error(`${ptr.dataToml}: no draft cut from the sequences' transcripts, or a transcript is missing`);
    process.exit(EXIT.error);
  }

  console.log(`Episode: ${ptr.dataToml}`);
  const { jwt, projectId } = await resolveProjectId(ptr.projectId);
  const { doc, project: info } = await createBackup(jwt, projectId, {});
  console.log(`Project: "${info.name}"`);

  const say = adviceFrom("pins");
  let unsettled = false;
  for (const { name, draft } of drafts) {
    const was = fs.readFileSync(draft, "utf8");
    const done = await pinRepeats(readTape(resolveProject(doc), sources), was);
    unsettled ||= done.stale.some((s) => "why" in s.now);
    console.log(`\n${rel(draft)}: ${done.draft === was ? "nothing to pin" : `${done.pins.length} line(s) said again, pinned to the last take`}`);
    for (const l of pinsReport(done)) console.log(l);
    if (done.draft === was) continue;
    if (doc.compositions.some((c) => c.name === name)) {
      const changed = new Set([...done.pins, ...done.stale].map((p) => p.line));
      const other = (await pullComposition(doc, sources, name, done.draft)).pins.filter((p) => changed.has(p.line));
      for (const p of other) console.log(`  "${name}" plays line ${p.line} from ${formatTimeHundredths(p.at)}: ${say("apply", ptr.episodeDir, { flags: { composition: name } })} moves it to the {@t}, ${say("pull", ptr.episodeDir, { flags: { composition: name } })} writes the take it plays`);
    }
    if ("dry-run" in options) console.log(`--dry-run: nothing written`);
    else fs.writeFileSync(draft, done.draft);
  }
  process.exit(unsettled ? EXIT.refused : EXIT.done);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
