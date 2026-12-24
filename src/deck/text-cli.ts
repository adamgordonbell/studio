// The type sizes a deck shows, state by state: for `studio lint`'s deck checks (src/tools/helpers/deck-layout.py reads the
// file this writes). Each click state of the compile is opened, settled, and its visible text measured in the
// frame's pixels (browser.ts Live.text).
//
//   npx tsx src/deck/text-cli.ts <slides.md> <clicks.json> <out.json> [--size WxH] [--query q] [--cache-dir DIR]
import fs from "node:fs";
import { buildDeck, serve } from "./build";
import { openDeck, type TextRun } from "./browser";
import type { DeckClick } from "./render";

const arg = (args: string[], k: string, d?: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};

async function main() {
  const args = process.argv.slice(2);
  const [entry, clicksPath, out] = args;
  if (!entry || !clicksPath || !out) {
    console.error("usage: text-cli <slides.md> <clicks.json> <out.json> [--size WxH] [--query q] [--cache-dir DIR]");
    process.exit(2);
  }
  const clicks = JSON.parse(fs.readFileSync(clicksPath, "utf8")) as DeckClick[];
  const [width, height] = arg(args, "--size", "1920x1080")!.split("x").map(Number);
  const build = buildDeck(entry, arg(args, "--cache-dir", "")!);
  const server = await serve(build);
  const live = await openDeck({
    url: server.url,
    entry,
    clicks,
    width,
    height,
    query: arg(args, "--query", "")!,
    withOver: false,
  });
  const states: { slide: number; click: number; runs: TextRun[] }[] = [];
  const seen = new Set<string>();
  try {
    for (const c of clicks) {
      const k = `${c.slide}:${c.click}`;
      if (seen.has(k)) continue;
      seen.add(k);
      await live.go(c.slide, c.click, c.face);
      await live.settle();
      states.push({ slide: c.slide, click: c.click, runs: await live.text() });
    }
  } finally {
    await live.close();
    server.close();
  }
  fs.writeFileSync(out, JSON.stringify({ width, height, states }));
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
