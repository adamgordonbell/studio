// Callouts at compile (docs/callouts.md): each mark is tied to what it draws on, and its target is found.
//
//  - A mark `on=<id>` gets a copy of that screenshot's entry (the card up at the mark's start), so it draws in the
//    card's space and moves with it, and an edit to the card is an edit to the mark (the preview's diff sees it).
//    Without dur= it holds as long as the card.
//  - `text="…"` is found by OCR (src/tools/ocr.ts): on the card's image, or, on the frame, in the picture on top
//    at the mark's start (a screen recording, a shot), mapped through that picture's crop and box. The box it
//    finds becomes the mark's `target`, in the card's shown part or the frame, as fractions. `rect=` is the target
//    as written.
//  - A highlighter learns whether its target is on a light page (it multiplies there) or a dark one.
//
// Nothing happens for a composition without marks.
import path from "node:path";
import { picturesAtFrame, sourcesIn } from "../compositor/evaluate";
import { msToFrame } from "../compositor/frames";
import { probeSource, probeSources } from "../compositor/probe";
import type { DrawOp, Sources } from "../compositor/types";
import { sharedOutDir } from "../paths";
import {
  backdrop,
  findText,
  meanLuma,
  ocrFrame,
  ocrImage,
  OcrUnavailableError,
  textSummary,
  type Box,
} from "../tools/ocr";
import type { Composition, LayerEntry } from "../types/composition";

type Props = Record<string, unknown>;
const FPS = 30;

export interface CalloutOptions {
  projectDir: string;
  outDir: string;
  log?: (s: string) => void;
}

const secs = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

/**
 * Size the size=auto cards from their text, tie every mark to its card and find its target, then have each card
 * zoom to its marks. Throws on a mark whose card or text is not there.
 */
export function applyCallouts(composition: Composition, o: CalloutOptions): Composition {
  const all = composition.layers.flatMap((l) => l.entries);
  const marks = all.filter((e) => e.component === "mark");
  const cards = all.filter((e) => e.component === "screenshot");
  if (!marks.length && !cards.length) return composition;
  const analysisDir = () => sharedOutDir(o.projectDir, o.outDir, "analysis");
  for (const c of cards) if ((c.props as Props).cardWidth === "auto") autoWidth(c, o, analysisDir);
  const onCard = new Map<LayerEntry, { startMs: number; p: Props }[]>();
  let sources: Sources | undefined;
  const sourcesNow = () => (sources ??= probeSources(sourcesIn(composition).video, o.projectDir));

  for (const m of marks) {
    const p = { ...(m.props as Props) };
    m.props = p;
    const on = p.on as string;
    const where = `mark ${p.kind as string} at ${secs(m.startMs)}`;
    let card: LayerEntry | undefined;
    if (on !== "frame") {
      card = cards
        .filter((c) => (c.props as Props).id === on && c.startMs <= m.startMs + 1 && c.endMs > m.startMs)
        .sort((a, b) => b.startMs - a.startMs)[0];
      if (!card) {
        const named = cards.filter((c) => (c.props as Props).id === on);
        if (named.length)
          throw new Error(
            `${where} on=${on}: that screenshot is not up then (it is up ${named.map((c) => `${secs(c.startMs)}–${secs(c.endMs)}`).join(", ")})`,
          );
        const ids = [...new Set(cards.map((c) => (c.props as Props).id as string))];
        throw new Error(
          `${where}: no screenshot has id=${on} (${ids.length ? `ids: ${ids.join(", ")}` : "no screenshots"})`,
        );
      }
      p.card = { startMs: card.startMs, endMs: card.endMs, props: card.props };
      onCard.set(card, [...(onCard.get(card) ?? []), { startMs: m.startMs, p }]);
      if (p.untilCard || m.endMs > card.endMs) m.endMs = card.endMs;
      p.durationMs = m.endMs - m.startMs;
    }
    const rect = p.rect as Box | undefined;
    if (rect) p.target = rect;
    const text = p.text as string | undefined;
    if (!text && !(p.kind === "highlight" && rect)) continue;
    try {
      if (card) {
        const cp = card.props as Props;
        const file = path.resolve(o.projectDir, cp.src as string);
        const crop = (cp.crop as Box | undefined) ?? [0, 0, 1, 1];
        const read = text ? ocrImage(file, analysisDir()) : undefined;
        // only what the card shows: text cropped away is neither marked nor counted by nth=
        const ocr = read && { ...read, lines: read.lines.filter((l) => inside(l.box, crop)) };
        if (ocr && text) {
          const found = findText(ocr, text, (p.nth as number | undefined) ?? 1);
          if (!found) throw new Error(`${where}: "${text}" is not on screenshot ${on} (it reads: ${textSummary(ocr)})`);
          // from the image to its shown part
          const shown = (b: Box): Box => [
            (b[0] - crop[0]) / crop[2],
            (b[1] - crop[1]) / crop[3],
            b[2] / crop[2],
            b[3] / crop[3],
          ];
          // a ring or box goes round the shape the text sits on (a pill, a button), never through it
          const round = p.kind === "circle" || p.kind === "box" ? backdrop(file, found, ocr) : found;
          p.target = shown(round);
          if (round !== found) p.textH = Math.round(shown(found)[3] * 1e4) / 1e4;
          if (p.kind === "arrow" || p.kind === "circle")
            p.avoid = nearby(ocr.lines.flatMap((l) => l.words.map((w) => shown(w.box))));
          o.log?.(`Callouts: ${where} found "${text}" on ${on}`);
        }
        if (p.kind === "highlight" && p.target) {
          const t = p.target as Box;
          const size = ocr ?? probeSource(file);
          const img: Box = [crop[0] + t[0] * crop[2], crop[1] + t[1] * crop[3], t[2] * crop[2], t[3] * crop[3]];
          p.light = meanLuma(file, img, size) > 0.5;
        }
      } else {
        const frame = msToFrame(m.startMs, FPS) + 1;
        const ctx = { sources: sourcesNow(), fps: FPS };
        const pic = topPicture(picturesAtFrame(composition, frame, ctx), composition.width, composition.height);
        if (!pic) throw new Error(`${where}: no picture is on screen to find "${text ?? ""}" in`);
        const info = ctx.sources[pic.src];
        const file = path.resolve(o.projectDir, pic.src);
        const ocr = pic.still ? ocrImage(file, analysisDir()) : ocrFrame(file, pic.srcTimeMs, analysisDir());
        const toFrame = (b: Box): Box => {
          const kx = pic.dst.w / pic.crop.w;
          const ky = pic.dst.h / pic.crop.h;
          const x = pic.dst.x + (b[0] * info.width - pic.crop.x) * kx;
          const y = pic.dst.y + (b[1] * info.height - pic.crop.y) * ky;
          const W = composition.width;
          const H = composition.height;
          return [x / W, y / H, (b[2] * info.width * kx) / W, (b[3] * info.height * ky) / H];
        };
        if (text) {
          const found = findText(ocr, text, (p.nth as number | undefined) ?? 1);
          if (!found) throw new Error(`${where}: "${text}" is not on screen (${pic.src} reads: ${textSummary(ocr)})`);
          p.target = toFrame(found);
          if (p.kind === "arrow" || p.kind === "circle")
            p.avoid = nearby(ocr.lines.flatMap((l) => l.words.map((w) => toFrame(w.box))));
          o.log?.(`Callouts: ${where} found "${text}" in ${pic.src}`);
          if (p.kind === "highlight") p.light = meanLuma(ocr.image, found, ocr) > 0.5;
        }
      }
    } catch (err) {
      if (!(err instanceof OcrUnavailableError)) throw err;
      o.log?.(`Callouts: ${where} is left out: ${err.message}`);
      p.target = undefined;
    }
    if (p.kind === "highlight" && p.light === undefined) p.light = false;
  }
  // the card's lines, to snap its zoom to, when OCR has read it already (a mark found text on it)
  for (const [card, ms] of onCard)
    zoomToMarks(card, ms, ms.some(({ p }) => p.text) ? cardLines(card, o, analysisDir) : []);
  return composition;
}

/** The text on screen at least this tall, of the frame's height, for a size=auto card. */
const AUTO_TEXT_H = 0.024;

/**
 * size=auto: the width that makes the card's text (the median line height OCR reads in its crop) AUTO_TEXT_H of
 * the frame's height, between 0.36 and 0.66 of its width. Without OCR, or text, the default width.
 */
function autoWidth(c: LayerEntry, o: CalloutOptions, analysisDir: () => string): void {
  const cp = { ...(c.props as Props) };
  c.props = cp;
  delete cp.cardWidth;
  const crop = (cp.crop as Box | undefined) ?? [0, 0, 1, 1];
  try {
    const ocr = ocrImage(path.resolve(o.projectDir, cp.src as string), analysisDir());
    const hs = ocr.lines
      .filter((l) => inside(l.box, crop))
      .map((l) => l.box[3])
      .sort((a, b) => a - b);
    if (!hs.length) return;
    const lineH = hs[Math.floor(hs.length / 2)];
    // text px = lineH / crop.h × card height, card height = card width × (crop px aspect)⁻¹
    const aspect = (crop[2] * ocr.width) / (crop[3] * ocr.height);
    const W = 1920;
    const H = 1080;
    const cardW = ((AUTO_TEXT_H * H) / (lineH / crop[3])) * aspect;
    cp.cardWidth = Math.round(Math.min(0.66, Math.max(0.36, cardW / W)) * 1000) / 1000;
    cp.autoSized = true;
    o.log?.(`Callouts: screenshot ${cp.id as string} size=auto → ${cp.cardWidth as number}`);
  } catch (err) {
    if (!(err instanceof OcrUnavailableError)) throw err;
  }
}

/** The text lines OCR reads in a card's shown part, as fractions of it (none without OCR). */
function cardLines(card: LayerEntry, o: CalloutOptions, analysisDir: () => string): Box[] {
  const cp = card.props as Props;
  const crop = (cp.crop as Box | undefined) ?? [0, 0, 1, 1];
  try {
    const ocr = ocrImage(path.resolve(o.projectDir, cp.src as string), analysisDir());
    const r = (n: number) => Math.round(n * 1e4) / 1e4;
    return ocr.lines
      .filter((l) => inside(l.box, crop))
      .map((l) => {
        const b = l.box;
        return [(b[0] - crop[0]) / crop[2], (b[1] - crop[1]) / crop[3], b[2] / crop[2], b[3] / crop[3]].map(r) as Box;
      });
  } catch (err) {
    if (!(err instanceof OcrUnavailableError)) throw err;
    return [];
  }
}

/**
 * Stamp a card's zoom to its marks (compositor/callout-card.ts): when the first draws, the region they cover, and
 * the card's lines of text, which the zoom snaps to.
 */
function zoomToMarks(card: LayerEntry, ms: { startMs: number; p: Props }[], lines: Box[]): void {
  const cp = card.props as Props;
  // zooming to the marks is asked for (zoom=on): by default the card shows its crop as it is
  if (cp.markZoom !== true) return;
  const boxes: Box[] = [];
  let textH = Infinity;
  for (const { p } of ms) {
    const t = p.target as Box | undefined;
    if (t) {
      const th = (p.textH as number | undefined) ?? t[3];
      // room for the mark itself round its target: a ring's clearance, an underline's drop below
      const ring = p.kind === "circle" || p.kind === "box" ? 0.6 * th : 0;
      const below = p.kind === "underline" ? 0.8 * th : ring;
      boxes.push([t[0] - ring, t[1] - ring, t[2] + 2 * ring, t[3] + ring + below]);
      textH = Math.min(textH, th);
    }
    for (const q of [p.to, p.from] as ([number, number] | undefined)[]) if (q) boxes.push([q[0], q[1], 0, 0]);
  }
  if (!boxes.length || !Number.isFinite(textH)) return;
  const x0 = Math.min(...boxes.map((b) => b[0]));
  const y0 = Math.min(...boxes.map((b) => b[1]));
  const x1 = Math.max(...boxes.map((b) => b[0] + b[2]));
  const y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
  const atMs = Math.min(...ms.filter(({ p }) => p.target ?? p.to).map((m) => m.startMs));
  const r = (n: number) => Math.round(n * 1e4) / 1e4;
  const props = {
    ...cp,
    zoom: { atMs, region: [r(x0), r(y0), r(x1 - x0), r(y1 - y0)], textH: r(textH), ...(lines.length ? { lines } : {}) },
  };
  card.props = props;
  for (const { p } of ms) (p.card as { props: Props }).props = props;
}

/** Whether a box is (mostly) inside the crop: its middle is. */
function inside(b: Box, crop: Box): boolean {
  const cx = b[0] + b[2] / 2;
  const cy = b[1] + b[3] / 2;
  return cx >= crop[0] && cx <= crop[0] + crop[2] && cy >= crop[1] && cy <= crop[1] + crop[3];
}

/** The words inside the space (0..1 both ways), at most 300 of them, rounded: what an arrow steers round. */
function nearby(boxes: Box[]): Box[] {
  const r = (n: number) => Math.round(n * 1e4) / 1e4;
  return boxes
    .filter((b) => b[0] < 1 && b[0] + b[2] > 0 && b[1] < 1 && b[1] + b[3] > 0)
    .slice(0, 300)
    .map((b) => b.map(r) as Box);
}

/** The picture a frame mark's text is looked for in: the topmost that covers a quarter of the frame or more. */
function topPicture(pics: DrawOp[], W: number, H: number): DrawOp | undefined {
  for (let i = pics.length - 1; i >= 0; i--) {
    const p = pics[i];
    if (p.dst.w * p.dst.h >= 0.25 * W * H && p.opacity > 0.5) return p;
  }
  return undefined;
}
