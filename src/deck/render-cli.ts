// Render a Slidev deck to video from a click list, on a virtual clock — the command-line shim over
// src/deck/render.ts (renderDeck), which materialize.ts also runs as a subprocess.
//
//   just deck <slides.md> <clicks.json> <out.mp4> [--fps 30] [--size 1920x1080] [--scale 2] [--duration S]
//        [--query nocap] [--url http://localhost:3140] [--keep-frames DIR] [--no-cache] [--cache-dir DIR]
//
// A deck with <Over> content also writes <out>.over.webm (that content alone, with alpha).
// clicks.json: [{ atMs, slide, click }, ...] in timeline order. The first entry is the state at 0.

import fs from "node:fs";
import { DeckClicksError, renderDeck, type DeckClick } from "./render";

function arg(args: string[], k: string, d?: string) {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
}

async function main() {
  const args = process.argv.slice(2);
  const [entry, clicksPath, out] = args;
  if (!entry || !clicksPath || !out || entry.startsWith("--")) {
    console.error(
      "usage: just deck <slides.md> <clicks.json> <out.mp4> [--fps 30] [--size WxH] [--duration S] [--query q] [--url U] [--no-cache] [--cache-dir DIR]",
    );
    process.exit(2);
  }
  const clicks = JSON.parse(fs.readFileSync(clicksPath, "utf8")) as DeckClick[];
  const [width, height] = arg(args, "--size", "1920x1080")!.split("x").map(Number);
  const durationSec = Number(arg(args, "--duration", "0"));
  try {
    await renderDeck({
      entry,
      clicks,
      out,
      fps: Number(arg(args, "--fps", "30")),
      width,
      height,
      scale: Number(arg(args, "--scale", "1")),
      query: arg(args, "--query", "")!,
      keepFrames: arg(args, "--keep-frames"),
      durationMs: durationSec ? durationSec * 1000 : undefined,
      url: arg(args, "--url"),
      cache: !args.includes("--no-cache"),
      cacheDir: arg(args, "--cache-dir"),
    });
  } catch (err) {
    if (err instanceof DeckClicksError) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
