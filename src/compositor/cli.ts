// Dump a composition's draw lists as JSONL, so a compositor in another language reads them without running TS.
//
//   tsx src/compositor/cli.ts <composition.json> --public-dir <dir>
//                             [--from-ms a --to-ms b | --frames a-b | --frame-list a,b,c]
//                             [--out file.jsonl] [--sources sources.json]
//
// Line 1: the header (DrawListHeader: size, fps, renderScale, background, sources, audio tracks, what is not drawn).
// Then one line per output frame: {"frame", "tMs", "ops": [Op…]} (src/compositor/types.ts), frames a..b-1, or
// the frames of --frame-list in the order given (each line names its frame).
// --sources: a JSON file of SourceInfo by src, in place of running ffprobe (written with --write-sources).

import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Composition } from "../types/composition";
import { drawListHeader, evaluateFrame, FPS, sourcesIn } from "./evaluate";
import { compositionFrames, msToFrame } from "./frames";
import { probeSources } from "./probe";
import { loadMouthTracks } from "../tools/mouth";
import { loadMattes } from "../tools/matte";
import type { Sources } from "./types";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main(): void {
  const file = process.argv[2];
  if (!file || file.startsWith("--")) {
    console.error(
      "usage: tsx src/compositor/cli.ts <composition.json> --public-dir <dir> [--from-ms a --to-ms b | --frames a-b | --frame-list a,b,c] [--out file.jsonl] [--sources sources.json] [--write-sources sources.json]",
    );
    process.exit(2);
  }
  const composition = JSON.parse(readFileSync(file, "utf-8")) as Composition;
  const total = compositionFrames(composition.durationMs);
  let from = 0;
  let to = total;
  const frames = arg("frames");
  if (frames) {
    const [a, b] = frames.split("-").map(Number);
    from = a;
    to = b + 1; // inclusive, as Remotion's --frames
  } else {
    if (arg("from-ms")) from = msToFrame(Number(arg("from-ms")), FPS);
    if (arg("to-ms")) to = msToFrame(Number(arg("to-ms")), FPS);
  }
  to = Math.min(to, total);
  const listed = arg("frame-list")
    ?.split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n < total);
  const wanted = listed ?? Array.from({ length: Math.max(0, to - from) }, (_x, i) => from + i);
  if (listed?.length) {
    from = Math.min(...listed);
    to = Math.max(...listed) + 1;
  }

  const given = arg("sources");
  let sources: Sources;
  if (given && existsSync(given)) sources = JSON.parse(readFileSync(given, "utf-8")) as Sources;
  else {
    const publicDir = arg("public-dir");
    if (!publicDir) throw new Error("--public-dir (where the composition's src paths resolve) or --sources is needed");
    sources = probeSources(sourcesIn(composition).video, publicDir);
  }
  const keep = arg("write-sources");
  if (keep) writeFileSync(keep, JSON.stringify(sources, null, 2) + "\n");

  const outPath = arg("out");
  const out = outPath ? createWriteStream(outPath) : process.stdout;
  const publicDir = arg("public-dir");
  const ctx = {
    sources,
    fps: FPS,
    mouths: publicDir ? loadMouthTracks(composition, publicDir) : {},
    mattes: publicDir ? loadMattes(composition, publicDir) : {},
  };
  out.write(JSON.stringify({ ...drawListHeader(composition, sources, FPS), fromFrame: from, toFrame: to }) + "\n");
  for (const f of wanted) out.write(JSON.stringify(evaluateFrame(composition, f, ctx)) + "\n");
  if (outPath) {
    (out as ReturnType<typeof createWriteStream>).end();
    console.error(`${wanted.length} frames (${from}..${to - 1}) → ${outPath}`);
  }
}

main();
