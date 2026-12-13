// Text in an image or a video frame, by Apple Vision (scripts/ocr-text.swift), for marks that find their target by
// what it says (`mark circle text="kubectl apply"`, docs/callouts.md). The recognised lines and words are kept as
// an analysis sidecar keyed by the image's contents (a frame: the recording's file and the time), so a recompile
// reads them back; matching a phrase against them is pure (findText) and costs nothing.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "ocr-text.swift");
/** What reads the text. A change to the request's settings gets a new version. */
export const OCR_ANALYSER = "apple-vision-text/accurate@1";

export class OcrUnavailableError extends Error {
  constructor(why: string) {
    super(`text cannot be found here: ${why}`);
    this.name = "OcrUnavailableError";
  }
}

export type Box = [number, number, number, number];
export interface OcrWord {
  text: string;
  box: Box;
}
export interface OcrLine {
  text: string;
  conf: number;
  box: Box;
  words: OcrWord[];
}
export interface OcrResult {
  analyser: string;
  /** the image that was read (a frame: the PNG taken from the recording) */
  image: string;
  width: number;
  height: number;
  lines: OcrLine[];
}

/** The reader, compiled once per version of its source into ~/.cache/studio/bin. Needs macOS (Vision) and swiftc. */
export function ocrBinary(): string {
  if (process.platform !== "darwin") throw new OcrUnavailableError("it needs Apple Vision (macOS)");
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `ocr-text-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("xcrun", ["swiftc", "-O", SWIFT_SRC, "-o", `${bin}.tmp`], { encoding: "utf-8" });
  if (r.status !== 0)
    throw new OcrUnavailableError(
      `swiftc failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`,
    );
  renameSync(`${bin}.tmp`, bin);
  return bin;
}

const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The text in an image file, read once per its contents into `analysisDir`. */
export function ocrImage(file: string, analysisDir: string): OcrResult {
  const key = sha(readFileSync(file));
  const out = path.join(analysisDir, `${key}.text.json`);
  const cached = readCached(out);
  if (cached) return cached;
  return runOcr(file, out);
}

/**
 * The text in a recording's frame at `timeMs` (ms of the file), read once into `analysisDir`. The frame is taken
 * with ffmpeg as the renderer would show it (accurate seek), as a PNG beside the result.
 */
export function ocrFrame(file: string, timeMs: number, analysisDir: string): OcrResult {
  const st = statSync(file);
  const key = sha(`${path.resolve(file)}|${st.size}|${st.mtimeMs}|${Math.round(timeMs)}`);
  const out = path.join(analysisDir, `${key}.frame-text.json`);
  const cached = readCached(out);
  if (cached) return cached;
  const png = path.join(analysisDir, `${key}.frame.png`);
  mkdirSync(analysisDir, { recursive: true });
  execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", (timeMs / 1000).toFixed(3), "-i", file, "-frames:v", "1", png]);
  return runOcr(png, out);
}

function readCached(file: string): OcrResult | undefined {
  try {
    const r = JSON.parse(readFileSync(file, "utf-8")) as OcrResult;
    return r.analyser === OCR_ANALYSER ? r : undefined;
  } catch {
    return undefined;
  }
}

function runOcr(image: string, out: string): OcrResult {
  const raw = execFileSync(ocrBinary(), [image], { encoding: "utf-8", maxBuffer: 64 << 20 });
  const j = JSON.parse(raw.trim().split("\n")[0]) as Omit<OcrResult, "analyser" | "image">;
  const result: OcrResult = { analyser: OCR_ANALYSER, image, width: j.width, height: j.height, lines: j.lines };
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result));
  return result;
}

// --- matching ---

const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

interface Row {
  words: OcrWord[];
  y: number;
  h: number;
}

/** The words in reading order: Vision's line fragments joined into rows (by vertical overlap), left to right. */
export function readingRows(r: OcrResult): Row[] {
  const lines = [...r.lines].sort((a, b) => a.box[1] - b.box[1]);
  const rows: Row[] = [];
  for (const l of lines) {
    const cy = l.box[1] + l.box[3] / 2;
    const row = rows.find((w) => Math.abs(w.y + w.h / 2 - cy) < 0.5 * Math.min(w.h, l.box[3]));
    const words = l.words.length ? l.words : [{ text: l.text, box: l.box }];
    if (row) row.words.push(...words);
    else rows.push({ words: [...words], y: l.box[1], h: l.box[3] });
  }
  for (const row of rows) row.words.sort((a, b) => a.box[0] - b.box[0]);
  return rows.sort((a, b) => a.y - b.y);
}

/**
 * Where `query` is written, as a box (fractions of the image): its `nth` occurrence in reading order (1-based), case
 * not minded. A query is matched within a row, words joined by single spaces, and may start or end inside a word
 * (`$LATEST` in `'$LATEST'`): the box then takes that part of the word's box by its share of the characters.
 */
export function findText(r: OcrResult, query: string, nth = 1): Box | undefined {
  const q = norm(query).trim().replace(/\s+/g, " ");
  if (!q) return undefined;
  let seen = 0;
  for (const row of readingRows(r)) {
    const parts = row.words.map((w) => norm(w.text));
    const text = parts.join(" ");
    const starts: number[] = [];
    let at = 0;
    for (const p of parts) {
      starts.push(at);
      at += p.length + 1;
    }
    let from = 0;
    for (;;) {
      const i = text.indexOf(q, from);
      if (i < 0) break;
      from = i + 1;
      if (++seen < nth) continue;
      const j = i + q.length;
      let x0 = Infinity;
      let x1 = -Infinity;
      let y0 = Infinity;
      let y1 = -Infinity;
      row.words.forEach((w, k) => {
        const s = starts[k];
        const e = s + parts[k].length;
        if (e <= i || s >= j) return;
        const a = (Math.max(i, s) - s) / parts[k].length;
        const b = (Math.min(j, e) - s) / parts[k].length;
        x0 = Math.min(x0, w.box[0] + a * w.box[2]);
        x1 = Math.max(x1, w.box[0] + b * w.box[2]);
        y0 = Math.min(y0, w.box[1]);
        y1 = Math.max(y1, w.box[1] + w.box[3]);
      });
      if (x1 > x0) return [x0, y0, x1 - x0, y1 - y0];
    }
  }
  return undefined;
}

/** The text read, row by row, for an error message when a phrase is not found. */
export function textSummary(r: OcrResult, max = 12): string {
  return readingRows(r)
    .slice(0, max)
    .map((row) => row.words.map((w) => w.text).join(" "))
    .join(" | ");
}

/** The mean luma (0..1) of the part `box` (fractions) of an image file: light under a mark, or dark. */
export function meanLuma(file: string, box: Box, size: { width: number; height: number }): number {
  const x = Math.max(0, Math.floor(box[0] * size.width));
  const y = Math.max(0, Math.floor(box[1] * size.height));
  const w = Math.max(1, Math.min(size.width - x, Math.ceil(box[2] * size.width)));
  const h = Math.max(1, Math.min(size.height - y, Math.ceil(box[3] * size.height)));
  const raw = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-vf",
      `crop=${w}:${h}:${x}:${y},scale=1:1:flags=area,format=gray`,
      "-f",
      "rawvideo",
      "-",
    ],
    { maxBuffer: 1 << 20 },
  );
  return raw.length ? raw[0] / 255 : 1;
}

/** An image region's pixels, RGB, read with ffmpeg: the region in image px, clamped to the image. */
function readRegion(
  file: string,
  size: { width: number; height: number },
  r: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number; px: Buffer } {
  const x = Math.max(0, Math.floor(r.x));
  const y = Math.max(0, Math.floor(r.y));
  const w = Math.max(1, Math.min(size.width - x, Math.ceil(r.w)));
  const h = Math.max(1, Math.min(size.height - y, Math.ceil(r.h)));
  const px = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-vf", `crop=${w}:${h}:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"],
    { maxBuffer: 1 << 26 },
  );
  return { x, y, w, h, px };
}

/**
 * The shape the text sits on, when it sits on one: a pill, badge or button whose fill differs from what is round
 * it ("Merged" on its purple pill). Grows the text box out, side by side, while the next row or column out is
 * mostly the fill just outside the text, up to 2.5 text heights; returns the box grown (fractions of the image), or
 * the text box itself when the text is on the page's own background.
 */
export function backdrop(file: string, box: Box, size: { width: number; height: number }): Box {
  const W = size.width;
  const H = size.height;
  const t = { x: box[0] * W, y: box[1] * H, w: box[2] * W, h: box[3] * H };
  const reach = 2.5 * t.h;
  const reg = readRegion(file, size, {
    x: t.x - reach - 2,
    y: t.y - reach - 2,
    w: t.w + 2 * reach + 4,
    h: t.h + 2 * reach + 4,
  });
  const at = (x: number, y: number): [number, number, number] => {
    const i = ((Math.round(y) - reg.y) * reg.w + (Math.round(x) - reg.x)) * 3;
    return [reg.px[i], reg.px[i + 1], reg.px[i + 2]];
  };
  const inReg = (x: number, y: number) => x >= reg.x && y >= reg.y && x < reg.x + reg.w && y < reg.y + reg.h;
  const near = (a: number[], b: number[], tol: number) =>
    Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) <= tol;
  const median = (cs: [number, number, number][]): number[] =>
    [0, 1, 2].map((k) => cs.map((c) => c[k]).sort((a, b) => a - b)[Math.floor(cs.length / 2)] ?? 0);
  // the fill just outside the text's box, and the page round the whole region
  const ring: [number, number, number][] = [];
  for (let x = t.x; x <= t.x + t.w; x += Math.max(1, t.w / 40))
    for (const y of [t.y - 2, t.y + t.h + 2]) if (inReg(x, y)) ring.push(at(x, y));
  for (let y = t.y; y <= t.y + t.h; y += Math.max(1, t.h / 10))
    for (const x of [t.x - 2, t.x + t.w + 2]) if (inReg(x, y)) ring.push(at(x, y));
  const edge: [number, number, number][] = [];
  for (let x = reg.x; x < reg.x + reg.w; x += Math.max(1, reg.w / 60))
    edge.push(at(x, reg.y), at(x, reg.y + reg.h - 1));
  for (let y = reg.y; y < reg.y + reg.h; y += Math.max(1, reg.h / 30))
    edge.push(at(reg.x, y), at(reg.x + reg.w - 1, y));
  if (!ring.length || !edge.length) return box;
  const fill = median(ring);
  const page = median(edge);
  if (near(fill, page, 60)) return box;
  // grow each side while the line just past it is mostly the fill
  const mostly = (pts: [number, number][]) => {
    const ok = pts.filter(([x, y]) => inReg(x, y) && near(at(x, y), fill, 70)).length;
    return ok >= 0.6 * pts.length;
  };
  let [l, r, u, d] = [t.x, t.x + t.w, t.y, t.y + t.h];
  const line = (a: number, b: number, fixed: number, vertical: boolean): [number, number][] => {
    const out: [number, number][] = [];
    const n = 24;
    for (let i = 0; i <= n; i++) {
      const v = a + ((b - a) * i) / n;
      out.push(vertical ? [fixed, v] : [v, fixed]);
    }
    return out;
  };
  // the next line out on a side is mostly the fill, or one a little further is (past an icon on the shape)
  const step = (side: 0 | 1 | 2 | 3): number => {
    for (let k = 1; k <= Math.max(1, Math.round(0.8 * t.h)); k++) {
      const pts =
        side === 0
          ? line(u, d, l - k, true)
          : side === 1
            ? line(u, d, r + k, true)
            : side === 2
              ? line(l, r, u - k, false)
              : line(l, r, d + k, false);
      if (mostly(pts)) return k;
      if (side >= 2) break; // above and below, the shape's own edge: no looking past it
    }
    return 0;
  };
  let grew = true;
  while (grew) {
    grew = false;
    const kl = l > t.x - reach ? step(0) : 0;
    const kr = r < t.x + t.w + reach ? step(1) : 0;
    const ku = u > t.y - reach ? step(2) : 0;
    const kd = d < t.y + t.h + reach ? step(3) : 0;
    l -= kl;
    r += kr;
    u -= ku;
    d += kd;
    grew = kl + kr + ku + kd > 0;
  }
  // it must have grown on every side to be a shape round the text (not a band or a stripe running on)
  const hitLimit = l <= t.x - reach || r >= t.x + t.w + reach || u <= t.y - reach || d >= t.y + t.h + reach;
  if (hitLimit || l > t.x - 1 || r < t.x + t.w + 1) return box;
  return [l / W, u / H, (r - l) / W, (d - u) / H];
}
