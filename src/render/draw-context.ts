// What every draw list is made from, for the export (render, still, clip: ./native.ts) and the native preview
// (./preview-list.ts) alike: one place prepares a composition for evaluate() and builds its context, so the two
// cannot drift apart. The preview once built its own context and the export prepared mattes the preview never
// did; any frame evaluate() draws for one it now draws for the other.
//
// The preview's frames differ from the export's only through the knobs in QUALITY, and nowhere else (renderer/README.md
// § Preview, "What the preview leaves out"). tests/preview-parity.test.ts holds the preview's draw list to the
// export's for the same composition, frame for frame.

import { shapeChartBlocks } from "../compositor/chart-shape";
import { measureCollagePlates } from "../compositor/collage-plate";
import { shapeTitleBlocks } from "../compositor/titles-shape";
import { shapeTypeBlocks } from "../compositor/type-shape";
import { measureTypeMattes } from "../compositor/type-matte";
import { FPS, sourcesIn, type EvalContext } from "../compositor/evaluate";
import type { MatteIndex } from "../compositor/matte";
import type { MouthTrack } from "../compositor/mouth";
import { probeSources } from "../compositor/probe";
import type { Sources } from "../compositor/types";
import { span } from "../lib/trace";
import { loadMouthTracks } from "../tools/mouth";
import { finalMattes, loadMattes } from "../tools/matte";
import type { Composition } from "../types/composition";

/** The ways a draw's frames may be cheaper than a full-quality render's. Nothing else may differ. */
export interface DrawQuality {
  /** what the composition's recordings are read from: the 1080p proxy, or the recording itself (propsFor in
   *  src/commands/pipeline.ts swaps the paths; the ops are otherwise the same) */
  reads: "proxy" | "recording";
  /** make the person matte at the final level first (finalMattes: .accurate under STUDIO_MATTE_FINAL=accurate,
   *  else nothing to do), or draw the best level already made (compile's .balanced) */
  finalMatte: boolean;
}

/**
 * The knobs per use. The preview also takes, in the window: `--scale` (draw at a fraction of the composition's
 * size) and `--preview-proxy` (decode a half-size copy, crops scaled to it). Neither changes the draw list.
 */
export const QUALITY = {
  render: { reads: "recording", finalMatte: true },
  fast: { reads: "proxy", finalMatte: false },
  still: { reads: "proxy", finalMatte: false },
  preview: { reads: "proxy", finalMatte: false },
} as const satisfies Record<string, DrawQuality>;

/** Shape the composition's text with the renderer's binary (written into it): evaluate() lays type out from it. */
export function shapeText(composition: Composition, bin: string, fontsDir: string): void {
  shapeTypeBlocks(composition, bin, fontsDir);
  shapeTitleBlocks(composition, bin, fontsDir);
  // charts: their labels and every count-up string (docs/charts.md)
  shapeChartBlocks(composition, bin, fontsDir);
}

/**
 * Before a draw list is evaluated: the text shaped with the renderer's binary (editorial type, photo cards, stat
 * counters, title cards, lower thirds, charts), when there is one, and what the quality asks to be made first (the
 * final person matte).
 */
export function prepareDraw(
  composition: Composition,
  publicDir: string,
  q: DrawQuality,
  o: { bin?: string; fontsDir: string; log?: (s: string) => void },
): void {
  const log =
    o.log ??
    ((s: string) => {
      console.log(s);
    });
  if (q.finalMatte)
    span("person matte", () => {
      finalMattes(composition, publicDir, log);
    });
  const bin = o.bin;
  if (bin)
    span("shape text", () => {
      shapeText(composition, bin, o.fontsDir);
    });
}

/** Parts of the context a caller already has (the preview keeps them across recompiles; tests give sources). */
export interface KnownInputs {
  sources?: Sources;
  mouths?: Record<string, MouthTrack>;
  mattes?: Record<string, MatteIndex>;
}

/**
 * evaluate()'s context for a composition, after measuring into the composition what its layout reads from the
 * pictures (how much of each editorial type block the person hides, an image collage's scene brightness). Sources are
 * read with ffprobe, mouth tracks and person mattes from under publicDir, unless `known` has them.
 */
export function drawListContext(composition: Composition, publicDir: string, known: KnownInputs = {}): EvalContext {
  const sources = known.sources ?? span("probe sources", () => probeSources(sourcesIn(composition).video, publicDir));
  const ctx: EvalContext = {
    sources,
    fps: FPS,
    mouths: known.mouths ?? loadMouthTracks(composition, publicDir),
    mattes: known.mattes ?? loadMattes(composition, publicDir),
  };
  // where each editorial type block's lines go depends on how much of them the person hides (compositor/type-matte.ts)
  span("type mattes", () => {
    measureTypeMattes(composition, ctx, publicDir);
  });
  // an image collage's grade=match: the scene's brightness under each image (compositor/collage-plate.ts)
  span("collage plates", () => {
    measureCollagePlates(composition, ctx, publicDir);
  });
  return ctx;
}
