// Editorial type (docs/editorial-type.md): every type entry's lines shaped by the renderer itself
// (`studio-render --shape`, renderer/src/type.rs), stamped on the entry as `props.shaped`, before the draw list is
// written. The layout (./type-layout.ts) fits lines with these metrics and the renderer draws the same glyph ids,
// so the two cannot disagree about a line's width.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Composition } from "../types/composition";
import { TYPE_FONTS, typeLineFont, wantsWordLook, wordFont, type TypeProps } from "./type";
import type { ShapedLine } from "./type-layout";

/** The lines as drawn: editorial type is set in capitals. */
export const typeText = (line: string): string => line.toUpperCase();

/** Stamp `props.shaped` on every type entry (in place). One renderer run for the whole composition. */
export function shapeTypeBlocks(composition: Composition, bin: string, fontsDir: string): void {
  const entries = composition.layers.flatMap((l) => l.entries).filter((e) => e.component === "type");
  if (!entries.length) return;
  const ask = (text: string, font: (typeof TYPE_FONTS)[string]) => ({
    font: font.file,
    text: typeText(text),
    trackingEm: font.trackingEm,
    wordSpaceEm: font.wordSpaceEm,
  });
  // each block's lines in its own fonts, then (a block that may land in tight framing) in the word look's font
  const request = entries.flatMap((e) => {
    const p = e.props as unknown as TypeProps;
    const own = p.lines.map((l, i) => ask(l.text, typeLineFont(p, i)));
    return wantsWordLook(p) ? [...own, ...p.lines.map((l) => ask(l.text, wordFont(p)))] : own;
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-type-"));
  try {
    const file = path.join(dir, "shape.json");
    writeFileSync(file, JSON.stringify(request));
    const out = execFileSync(bin, ["--shape", file, "--fonts", fontsDir], { encoding: "utf-8" });
    const shaped = JSON.parse(out) as ShapedLine[];
    let i = 0;
    for (const e of entries) {
      const p = e.props as unknown as TypeProps;
      p.shaped = p.lines.map(() => shaped[i++]);
      if (wantsWordLook(p)) p.shapedWord = p.lines.map(() => shaped[i++]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
