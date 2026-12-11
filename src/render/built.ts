// What a render is built from (src/changed.ts: Built), gathered from the out dir: the composition and
// each deck's hashes and clicks. Written beside the output as <output>.built.json (outputs.ts) and
// diffed against the current build by `render --changed`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Built } from "../changed";
import type { DeckClick } from "../deck/materialize";
import { toPublicPath } from "../paths";
import type { Composition } from "../types/composition";

export function collectBuilt(projectDir: string, outDir: string, compositionPath: string): Built {
  const composition = JSON.parse(readFileSync(compositionPath, "utf-8")) as Composition;
  const decks: Built["decks"] = {};
  for (const d of readdirSync(outDir)) {
    const m = /^deck-(.+)$/.exec(d);
    const state = path.join(outDir, d, "state.json");
    if (!m || !existsSync(state)) continue;
    decks[m[1]] = {
      src: toPublicPath(projectDir, path.join(outDir, d, `${m[1]}.mp4`)),
      ...(JSON.parse(readFileSync(state, "utf-8")) as { global: string; slides: string[] }),
      clicks: JSON.parse(readFileSync(path.join(outDir, d, "clicks.json"), "utf-8")) as DeckClick[],
    };
  }
  return { composition, decks };
}
