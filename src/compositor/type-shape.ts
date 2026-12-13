// Editorial type (docs/editorial-type.md): every type entry's lines shaped by the renderer itself
// (`studio-render --shape`, renderer/src/type.rs), stamped on the entry as `props.shaped`, before the draw list is
// written. The layout (./type-layout.ts) fits lines with these metrics and the renderer draws the same glyph ids,
// so the two cannot disagree about a line's width.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Composition } from "../types/composition";
import { CARD_FONT, type PhotoCardProps } from "./photo-card";
import { typeLineFont, type TypeProps } from "./type";
import type { ShapedLine } from "./type-layout";

/** The lines as drawn: editorial type is set in capitals. */
export const typeText = (line: string): string => line.toUpperCase();

/** Stamp `props.shaped` on every type and photo-card entry (in place). One renderer run for the whole composition. */
export function shapeTypeBlocks(composition: Composition, bin: string, fontsDir: string): void {
  const entries = composition.layers
    .flatMap((l) => l.entries)
    .filter((e) => e.component === "type" || e.component === "photo-card");
  if (!entries.length) return;
  // each entry's lines as text in a font: a type block's per line, a photo card's all in CARD_FONT
  const linesOf = (e: (typeof entries)[number]) => {
    if (e.component === "photo-card")
      return (e.props as unknown as PhotoCardProps).lines.map((text) => ({ text, font: CARD_FONT }));
    const p = e.props as unknown as TypeProps;
    return p.lines.map((l, i) => ({ text: l.text, font: typeLineFont(p, i) }));
  };
  const request = entries.flatMap((e) =>
    linesOf(e).map(({ text, font }) => ({
      font: font.file,
      text: typeText(text),
      trackingEm: font.trackingEm,
      wordSpaceEm: font.wordSpaceEm,
    })),
  );
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-type-"));
  try {
    const file = path.join(dir, "shape.json");
    writeFileSync(file, JSON.stringify(request));
    const out = execFileSync(bin, ["--shape", file, "--fonts", fontsDir], { encoding: "utf-8" });
    const shaped = JSON.parse(out) as ShapedLine[];
    let i = 0;
    for (const e of entries) {
      const p = e.props as { shaped?: ShapedLine[] };
      p.shaped = linesOf(e).map(() => shaped[i++]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
