#!/usr/bin/env tsx
/**
 * filler-baseline.ts — how many fillers you leave in, from episodes you have published.
 *
 *   descript filler-baseline <name>=<backup.debackup>#<composition> … <name>=<transcript.md> …
 *   descript filler-baseline                 the same sources again
 *   … --out <file.json>                      default ~/.config/studio/filler-baseline.json
 *
 * `descript problems list --rule filler --dense` reads the file and holds an episode against it. Reads files on this
 * machine only. A backup gives um, uh, like and right with their times; name the composition that was published. A
 * published transcript (`**Name:** …`) gives like and right alone, since ums and uhs are cleaned out of those.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import { baselinePath, makeBaseline, readBaseline, transcriptWords, type Baseline, type Source } from "../lib/filler-baseline.js";
import { heardIn } from "../lib/plays.js";
import { spokenOf } from "../lib/filler-density.js";
import type { DescriptDocument } from "../lib/types.js";
import { jsonIn } from "../lib/zip-json.js";
import { runMain } from "./exit.js";
import { commandFlags } from "./flags.js";
import { inputPath } from "./typed-path.js";

function sourceOf(arg: string): Source {
  const [, name, file, comp] = /^([^=]+)=(.+?)(?:#(.+))?$/.exec(arg) ?? [];
  if (!file || (file.endsWith(".debackup") ? !comp : comp)) throw new Error(`"${arg}": give <name>=<backup.debackup>#<composition> or <name>=<transcript.md>`);
  return { name, file: inputPath(file), ...(comp ? { comp } : {}) };
}

async function wordsIn({ file, comp }: Source): Promise<Parameters<typeof makeBaseline>[0][number]["words"]> {
  if (!comp) return transcriptWords(fs.readFileSync(file, "utf8"));
  const project = resolveProject(await jsonIn<DescriptDocument>(await JSZip.loadAsync(fs.readFileSync(file)), "document.json"));
  return spokenOf(heardIn(project, comp).words);
}

const lineOf = (speaker: string, u: Baseline["usual"][number]["speakers"][string]): string =>
  `  ${speaker.padEnd(18)} ${String(u.episodes).padStart(2)} episode(s) ${String(u.words).padStart(6)} words  ${u.per100.toFixed(1)} per 100 words` +
  (u.window ? `, ${u.perMinute?.toFixed(1)} a minute talking; in 20 s: middle ${u.window.median}, nine in ten at most ${u.window.p90}, most ${u.window.max}` : "");

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("filler-baseline", { writes: ["out"] });
  const out = options.out ?? baselinePath();
  const sources = positional.length > 0 ? positional.map(sourceOf) : (readBaseline(out) ?? readBaseline())?.episodes.map((e) => e.source);
  if (!sources) throw new Error(`no baseline at ${out} to make again: name the episodes, <name>=<backup.debackup>#<composition> or <name>=<transcript.md>`);
  const read: { source: Source; words: Awaited<ReturnType<typeof wordsIn>> }[] = [];
  for (const source of sources) read.push({ source, words: await wordsIn(source) });
  const made = makeBaseline(read, new Date().toISOString().slice(0, 10));
  fs.writeFileSync(out, `${JSON.stringify(made, null, 1)}\n`);
  for (const u of made.usual) {
    console.log(`${u.cast}, ${u.counted === "like right" ? "from transcripts (like and right only)" : "from compositions (um, uh, like, right)"}`);
    for (const [s, x] of Object.entries(u.speakers)) console.log(lineOf(s, x));
  }
  console.log(`→ ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
