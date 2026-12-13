// Editorial type, the layout (docs/editorial-type.md): a block of 2-4 lines, each fitted to one column so short lines
// come out huge, split around the speaker's face: a group above the brow, a group on the chest, and the line that
// crosses the hair behind the person. One layout per block from the face over its whole duration, so nothing follows
// the head. The rules are R6's (~/para/projects/studio-next/research/r6-editorial-type.md § 4), with the constants
// the Oren John fixture settled (~/sandbox/studio-next/fixtures/oren/block.json → rules).
//
// Glyph metrics come from the renderer's own shaper (`studio-render --shape`, ./type-shape.ts), in em, so the
// fit here and the glyphs drawn there agree to the pixel.
import type { Rect } from "./types";

/** One shaped glyph, em units: pen x (tracking and word space applied), and its ink box ([left, top, width, height],
 *  top measured up from the baseline) or none for a space. */
export interface ShapedGlyph {
  id: number;
  x: number;
  ink?: [number, number, number, number];
}
export interface ShapedLine {
  text: string;
  font: string;
  /** cap height, em */
  capEm: number;
  glyphs: ShapedGlyph[];
}

/** A face box in frame px at one composition time. */
export type FaceBox = Rect;

export type Place = "auto" | "above" | "behind" | "below";

export interface PlacedLine {
  /** px per em */
  size: number;
  /** glyph pen xs, frame px */
  xs: number[];
  baseline: number;
  capH: number;
  /** ink extent along x, frame px */
  inkL: number;
  inkR: number;
  group: "upper" | "lower";
  behind: boolean;
}

/** How much of each word the person hides at the block's worst sampled frame, as laid out (0–1). */
export interface LineReport {
  text: string;
  behind: boolean;
  /** the whole line's ink */
  hidden: number;
  words: { text: string; hidden: number }[];
  /** the deepest covered column, of the cap height */
  depth: number;
  /** letters more than half hidden, as "R(3)" (the letter and its place in the line, from 1) */
  letters: string[];
  hero: boolean;
}

export interface BlockLayout {
  lines: PlacedLine[];
  report: LineReport[];
  /** the placement the search chose: lines up, the upper group's shift (px) and scale */
  /** the placement chosen: lines up, the behind line's bottom (px, and in fh above the face top), shift, scale */
  chosen: {
    split: number;
    base: number;
    aboveFace?: number;
    dx: number;
    scale: number;
    score: number;
    tight?: boolean;
    room?: number;
  };
  /** what it was placed around, for a debug overlay */
  head?: { brow: number; chin: number; union: Rect };
  column: { x: number; w: number };
  /** the face moved too much over the block: everything is in front, above */
  moved?: boolean;
}

export const RULES = {
  /** column width, of the frame's width; landscape also keeps it within this many face widths */
  columnFrac: 0.79,
  columnFaces: 2.6,
  /** a block that goes behind the head: a wider column, so the head clips its lines rather than hiding them */
  columnFracBehind: 0.79,
  columnFacesBehind: 3.6,
  /** the most of a line's ink the head may hide for it to go behind (the head: the face box ± 8%) */
  maxHidden: 0.45,
  /** cap height bounds, of the frame's height */
  capMaxFrac: 0.24,
  lineGapFrac: 0.012,
  /** top margin (a phone's UI on a vertical video), bottom limit */
  topMarginPortrait: 0.15,
  topMarginLandscape: 0.06,
  bottomPortrait: 0.86,
  bottomLandscape: 0.96,
  /** the last upper line's baseline sits this far above the brow, of the frame's height */
  browClearanceFrac: 0.005,
  /** the lower group starts this many face heights under the chin (just under the collar) */
  collarDrop: 0.32,
  collarDropLandscape: 0.12,
  /** the brow and the hair line within a face detector's box (MediaPipe: about brow to chin) */
  browInBox: 0.12,
  hairAboveBox: 0.55,
  /** the head's union over the block bigger than this many boxes: he moved, put everything in front */
  maxUnionRatio: 2.5,
};

/**
 * Where a behind line goes and how much of it the person may hide: R13's measures of 52 lines (11 Oren John blocks,
 * 13 DOAC cold opens; ~/sandbox/studio-next/reference/measure/all.json). The block is placed by these face-relative
 * rules first (fy, fh: the face box's top and height), then nudged within them so the matte (./type-matte.ts:
 * `samples` frames of the block on a `cellPx` grid, the worst frame counting) lands in the band. One place for them.
 */
export const OCCLUSION = {
  samples: 6,
  cellPx: 10,
  /** a behind line's text hidden: the band aimed for (median measured 9.5%), and never past `lineMax` */
  band: { normal: [0.05, 0.15], more: [0.12, 0.24], less: [0.02, 0.08] } as Record<string, [number, number]>,
  lineMax: 0.27,
  /** a hero line (one word, cap height 0.7-1.1 fh) may go deeper */
  heroBand: [0.16, 0.26] as [number, number],
  heroCapFh: 0.7,
  /** per word: hidden at most this (a word under 4 letters: `shortWordMax`) */
  wordMax: 0.27,
  shortWordMax: 0.15,
  /** the head clips the bottom of the letters: the covered height in any column, of the cap height */
  depthMax: 0.45,
  heroDepthMax: 0.8,
  /** a glyph more than this hidden counts as hidden; the line's first and last never are */
  letterHidden: 0.5,
  /** a glyph more than this hidden is gone: at most one a word, never its first or last */
  letterGone: 0.9,
  /** the behind line's centre sits this far above the face top, of fh (median 0.65); its bottom 0.1-0.5 fh above */
  centreAboveFace: [0.5, 0.75] as [number, number],
  bottomAboveFace: [0.1, 0.5] as [number, number],
  /** a hero word may drop to forehead level: its bottom this far below the face top (never to the eyes) */
  heroBottomBelowFace: 0.2,
  /** a line hidden less than this is in clear space (the line above the behind one): no band */
  clear: 0.02,
  /** front lines: cap height at most this of fh (a single big word: `frontHeroCapFh`) */
  frontCapFh: 0.9,
  frontHeroCapFh: 1.1,
  /** the nudge: the behind line's bottom tried at these steps (of fh) inside its window, scales, sideways steps */
  bottomStepFh: 0.1,
  scales: [1, 0.9, 0.8],
  dxStep: 0.02,
  /** a spot for the behind line with less room than this above it (of H) is not tried */
  minRoomH: 0.1,
  /** the score per unit of the smallest line's cap height, of H: bigger type wins */
  sizeWeight: 20,
  /** sideways: small is the template's (0.12 W); further, to clear a big face, costs more */
  dxMax: 0.24,
  dxFree: 0.12,
};

/**
 * Tight framing (a selfie or a close-up: the face a third of the frame's height or more, the head near the top edge).
 * R13's window above the face is off the frame there, so the behind line goes across the head instead: big, at the
 * crown and brow, the head cutting through its full height and splitting it into a left and a right piece, like the
 * targets an image generator made from our frames (docs/editorial-type.md § Tight framing). What the head hides is a
 * word gap or an interior letter, so each piece still reads. Only the keys named here change; the rest is OCCLUSION.
 */
export const TIGHT = {
  /** tight when the face box is taller than this of the frame (Oren John's: 15-20% Vision, about 25% in our
   *  detector's bigger box; our selfie: 45-50%), or the room above its top (to the top margin) is under `roomFh` face
   *  heights (Oren's: 0.9-1.6) */
  faceFrac: 0.3,
  roomFh: 0.6,
  band: { normal: [0.15, 0.36], more: [0.25, 0.4], less: [0.08, 0.18] } as Record<string, [number, number]>,
  lineMax: 0.4,
  heroBand: [0.22, 0.38] as [number, number],
  /** a word may lose this much (it shows on both sides of the head); a 2-3 letter word too, its middle letter gone */
  wordMax: 0.45,
  shortWordMax: 0.4,
  /** the head passes through the whole line */
  depthMax: 1,
  heroDepthMax: 1,
  /** interior letters gone a word: one, two in a word of `longWord` letters or more; each costs a little (the gap wins) */
  gonePerWord: 1,
  gonePerLongWord: 2,
  longWord: 6,
  goneCost: 0.3,
  /** each letter gone past those (R13: 3) */
  goneExtra: 1.5,
  /** the look (a line behind the head, then lines in front) is worth this in the score (R13: 1); bigger here, since
   *  crossing the head is the only way behind */
  lookBonus: 2,
  /** the behind line's centre from 0.3 fh above the face top to 0.45 below it (the cap down to the eyes) */
  centreAboveFace: [-0.45, 0.3] as [number, number],
  bottomAboveFace: [-1, 0.3] as [number, number],
  heroBottomBelowFace: 1,
  /** smaller type is tried too, and scored like the rest */
  scales: [1, 0.9, 0.8, 0.7, 0.6],
  /** frame rules that change: cap height (a behind hero word, a front line), the margins, the column, the collar */
  capMaxFrac: 0.32,
  heroCapMaxFrac: 0.5,
  topMarginFrac: 0.02,
  bottomFrac: 0.985,
  columnFracBehind: 0.9,
  collarDrop: 0,
};

/** The person over the block: `frames` grids of w×h cells, `cell` px each, 0–255. */
export interface Coverage {
  w: number;
  h: number;
  cell: number;
  frames: Uint8Array[];
}

export interface LayoutOptions {
  /** the person's matte under the block (none: the face boxes stand in) */
  matte?: Coverage;
  occlude?: "more" | "less";
  /** per line, a shift after the search, of W and H */
  nudge?: ([number, number] | undefined)[];
}

/** Summed-area tables of each frame, for the mean coverage of any rect in O(1). */
function areaTables(c: Coverage): Float64Array[] {
  return c.frames.map((f) => {
    const t = new Float64Array((c.w + 1) * (c.h + 1));
    for (let y = 0; y < c.h; y++) {
      let row = 0;
      for (let x = 0; x < c.w; x++) {
        row += f[y * c.w + x] / 255;
        t[(y + 1) * (c.w + 1) + x + 1] = t[y * (c.w + 1) + x + 1] + row;
      }
    }
    return t;
  });
}

/** The face boxes as a stand-in matte: the head (hair to chin, the box ± 8%) and the shoulders under it. */
function faceMatte(faces: FaceBox[], W: number, H: number): Coverage {
  const cell = OCCLUSION.cellPx;
  const w = Math.ceil(W / cell);
  const h = Math.ceil(H / cell);
  return {
    w,
    h,
    cell,
    frames: faces.slice(0, 8).map((f) => {
      const m = new Uint8Array(w * h);
      const fill = (x0: number, y0: number, x1: number, y1: number) => {
        for (let y = Math.max(0, Math.floor(y0 / cell)); y < Math.min(h, Math.ceil(y1 / cell)); y++)
          for (let x = Math.max(0, Math.floor(x0 / cell)); x < Math.min(w, Math.ceil(x1 / cell)); x++)
            m[y * w + x] = 255;
      };
      fill(f.x - 0.08 * f.w, f.y - RULES.hairAboveBox * f.h, f.x + 1.08 * f.w, f.y + 1.1 * f.h);
      fill(f.x - 0.9 * f.w, f.y + 1.3 * f.h, f.x + 1.9 * f.w, H);
      return m;
    }),
  };
}

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};
const median = (xs: number[]): number => pct(xs, 50);

function inkSpan(line: ShapedLine): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const g of line.glyphs)
    if (g.ink) {
      lo = Math.min(lo, g.x + g.ink[0]);
      hi = Math.max(hi, g.x + g.ink[0] + g.ink[2]);
    }
  return lo < hi ? [lo, hi] : [0, 1];
}

/** The frozen head over the block (rule 1): brow at its lowest, chin at its lowest, the union of the head boxes. */
function frozenHead(faces: FaceBox[]) {
  const brow = pct(
    faces.map((f) => f.y + RULES.browInBox * f.h),
    90,
  );
  const chin = Math.max(...faces.map((f) => f.y + f.h));
  const faceH = median(faces.map((f) => f.h * (1 - RULES.browInBox)));
  const x0 = Math.min(...faces.map((f) => f.x - 0.08 * f.w));
  const x1 = Math.max(...faces.map((f) => f.x + 1.08 * f.w));
  const y0 = Math.min(...faces.map((f) => f.y - RULES.hairAboveBox * f.h));
  const fx0 = Math.min(...faces.map((f) => f.x));
  const fx1 = Math.max(...faces.map((f) => f.x + f.w));
  const fy0 = Math.min(...faces.map((f) => f.y));
  const one = median(faces.map((f) => f.w * f.h));
  const unionRatio = ((fx1 - fx0) * (chin - fy0)) / Math.max(one, 1);
  return {
    brow,
    chin,
    faceH,
    faceW: median(faces.map((f) => f.w)),
    fy: median(faces.map((f) => f.y)),
    fh: median(faces.map((f) => f.h)),
    cx: median(faces.map((f) => f.x + f.w / 2)),
    union: { x: x0, y: y0, w: x1 - x0, h: chin - y0 },
    moved: unionRatio > RULES.maxUnionRatio,
  };
}

/**
 * Place the block's lines in a W×H frame around `faces` (the face boxes over the block, frame px; none: centre).
 * `behindOk`: lines up by the head go behind the person (a matte is asked for). Where they go is searched (which
 * lines go up, how low, how big, how far aside) and scored on how much of each word the person hides
 * (`OCCLUSION`): a behind line partly hidden but readable, no word mostly gone, the key word's first letters seen.
 */
export function layoutBlock(
  shaped: ShapedLine[],
  faces: FaceBox[],
  W: number,
  H: number,
  place: Place,
  behindOk: boolean,
  opts: LayoutOptions = {},
): BlockLayout {
  const portrait = H > W;
  const head = faces.length ? frozenHead(faces) : undefined;
  // tight framing: the face too big and too high for R13's window above it (TIGHT)
  const room0 = head ? (head.fy - (portrait ? RULES.topMarginPortrait : RULES.topMarginLandscape) * H) / head.fh : 9;
  const tight =
    !!head &&
    behindOk &&
    place !== "above" &&
    place !== "below" &&
    (room0 < TIGHT.roomFh || head.fh > TIGHT.faceFrac * H);
  const O = tight
    ? { ...OCCLUSION, ...TIGHT }
    : { ...OCCLUSION, gonePerWord: 1, gonePerLongWord: 1, longWord: 99, goneCost: 0, goneExtra: 3, lookBonus: 1 };
  const topMargin = tight
    ? TIGHT.topMarginFrac * H
    : (portrait ? RULES.topMarginPortrait : RULES.topMarginLandscape) * H;
  const bottom = tight ? TIGHT.bottomFrac * H : (portrait ? RULES.bottomPortrait : RULES.bottomLandscape) * H;
  const gap = RULES.lineGapFrac * H;

  // rule 3: one column, every line fitted to it
  const wide = behindOk && place !== "above" && place !== "below";
  let cw = (wide ? (tight ? TIGHT.columnFracBehind : RULES.columnFracBehind) : RULES.columnFrac) * W;
  let cx = W / 2;
  if (!portrait && head) {
    cw = Math.min(cw, (wide ? RULES.columnFacesBehind : RULES.columnFaces) * head.faceW);
    const m = 0.04 * W;
    cx = Math.min(Math.max(head.cx, m + cw / 2), W - m - cw / 2);
  }
  const fit = shaped.map((l) => {
    const [lo, hi] = inkSpan(l);
    let size = cw / (hi - lo);
    // tight: a one-word line may go hero-sized (it goes up, behind the head); the rest to TIGHT.capMaxFrac
    const capMax = tight ? (/\s/.test(l.text.trim()) ? TIGHT.capMaxFrac : TIGHT.heroCapMaxFrac) : RULES.capMaxFrac;
    size = Math.min(size, (capMax * H) / l.capEm);
    return { l, lo, hi, size };
  });
  const n = fit.length;
  const words = shaped.map(wordsOf);

  // rule 4: split around the face
  const moved = !!head?.moved && !behindOk;
  const brow = head ? head.brow : 0.42 * H;
  const chin = head ? head.chin : 0.62 * H;
  const faceH = head ? head.faceH : 0.15 * H;
  const browBase = brow - RULES.browClearanceFrac * H;
  const lowerTop = chin + (tight ? TIGHT.collarDrop : portrait ? RULES.collarDrop : RULES.collarDropLandscape) * faceH;
  const capsAt = (k: number[], f: number) =>
    k.reduce((s, i) => s + fit[i].l.capEm * fit[i].size * f, 0) + gap * Math.max(0, k.length - 1);
  // a group that does not fit its room shrinks as one, so its lines keep their proportions
  const factor = (idx: number[], room: number) => {
    const need = capsAt(idx, 1) - gap * Math.max(0, idx.length - 1);
    const have = room - gap * Math.max(0, idx.length - 1);
    return need > have && need > 0 ? Math.max(0.2, have / need) : 1;
  };

  const cover = opts.matte ?? (head && behindOk ? faceMatte(faces, W, H) : undefined);
  const tables = cover ? areaTables(cover) : [];
  /** the mean person coverage of rects, area-weighted, at each frame */
  const hiddenIn = (rects: Rect[]): number[] => {
    if (!cover) return [0];
    const c = cover.cell;
    return tables.map((t) => {
      let got = 0;
      let area = 0;
      for (const r of rects) {
        const a = r.w * r.h;
        if (a <= 0) continue;
        const x0 = Math.max(0, Math.min(cover.w, r.x / c));
        const x1 = Math.max(0, Math.min(cover.w, (r.x + r.w) / c));
        const y0 = Math.max(0, Math.min(cover.h, r.y / c));
        const y1 = Math.max(0, Math.min(cover.h, (r.y + r.h) / c));
        area += a;
        if (x1 <= x0 || y1 <= y0) continue;
        // whole cells (a 10 px grid on 100+ px letters)
        const X0 = Math.floor(x0);
        const X1 = Math.ceil(x1);
        const Y0 = Math.floor(y0);
        const Y1 = Math.ceil(y1);
        const sum =
          t[Y1 * (cover.w + 1) + X1] -
          t[Y0 * (cover.w + 1) + X1] -
          t[Y1 * (cover.w + 1) + X0] +
          t[Y0 * (cover.w + 1) + X0];
        const cells = (X1 - X0) * (Y1 - Y0);
        // the part of the rect inside the frame takes the cells' mean
        const inside = (x1 - x0) * (y1 - y0) * c * c;
        got += (sum / cells) * inside;
      }
      return area > 0 ? got / area : 0;
    });
  };
  const glyphRects = (i: number, origin: number, size: number, baseline: number, gs: number[]): Rect[] =>
    gs.flatMap((g) => {
      const gl = fit[i].l.glyphs[g];
      if (!gl.ink) return [];
      const [l, t, w, h] = gl.ink;
      return [{ x: origin + (gl.x + l) * size, y: baseline - t * size, w: w * size, h: h * size }];
    });
  const band = O.band[opts.occlude ?? "normal"];

  /** where a line sits: centre x, baseline, size */
  interface Spot {
    cx: number;
    baseline: number;
    size: number;
  }
  const originOf = (i: number, s: Spot) => s.cx - ((fit[i].lo + fit[i].hi) / 2) * s.size;
  /** the covered height of a rect in any one column of cells, px, at its worst frame (the head clips letters from below) */
  const depthIn = (r: Rect): number => {
    if (!cover) return 0;
    const c = cover.cell;
    const x0 = Math.max(0, Math.floor(r.x / c));
    const x1 = Math.min(cover.w, Math.ceil((r.x + r.w) / c));
    const y0 = Math.max(0, Math.floor(r.y / c));
    const y1 = Math.min(cover.h, Math.ceil((r.y + r.h) / c));
    let worst = 0;
    for (const f of cover.frames)
      for (let x = x0; x < x1; x++) {
        let k = 0;
        for (let y = y0; y < y1; y++) if (f[y * cover.w + x] > 127) k++;
        worst = Math.max(worst, k);
      }
    return Math.min(worst * c, r.h);
  };
  /** a line at a spot against the matte, worst frame: the whole, each word, each glyph, the deepest column */
  const measure = (i: number, s: Spot) => {
    const o = originOf(i, s);
    const all = words[i].flatMap((w) => w.glyphs);
    const line = Math.max(...hiddenIn(glyphRects(i, o, s.size, s.baseline, all)));
    const per = words[i].map((w) => Math.max(...hiddenIn(glyphRects(i, o, s.size, s.baseline, w.glyphs))));
    const glyph = new Map<number, number>();
    for (const g of all) glyph.set(g, Math.max(...hiddenIn(glyphRects(i, o, s.size, s.baseline, [g]))));
    const capH = fit[i].l.capEm * s.size;
    const depth = Math.max(0, ...glyphRects(i, o, s.size, s.baseline, all).map(depthIn)) / Math.max(1, capH);
    return { line, per, glyph, depth };
  };
  const isHero = (i: number, capH: number) => words[i].length === 1 && !!head && capH >= O.heroCapFh * head.fh;
  /** how far a behind line at a spot is from R13's rules: 0 inside them; whether it is in its band */
  const judge = (i: number, s: Spot) => {
    const m = measure(i, s);
    const capH = fit[i].l.capEm * s.size;
    const hero = isHero(i, capH);
    const [lo, hi] = hero ? O.heroBand : band;
    let pen = 0;
    if (m.line <= O.clear) return { pen: 0, inBand: false, clear: true, m };
    pen += 8 * Math.max(0, lo - m.line, m.line - hi);
    if (m.line > O.lineMax) pen += 5 + 20 * (m.line - O.lineMax);
    words[i].forEach((w, k) => {
      const max = w.text.length < 4 ? O.shortWordMax : O.wordMax;
      if (m.per[k] > max && !hero) pen += 3 + 20 * (m.per[k] - max);
      // at most one letter gone a word, and never its first or last
      const gone = w.glyphs.filter((g) => (m.glyph.get(g) ?? 0) > O.letterGone);
      const goneOk = w.glyphs.length >= O.longWord ? O.gonePerLongWord : O.gonePerWord;
      if (gone.length > goneOk) pen += O.goneExtra * (gone.length - goneOk);
      pen += O.goneCost * gone.length;
      if (gone.includes(w.glyphs[0]) || gone.includes(w.glyphs[w.glyphs.length - 1])) pen += 3;
    });
    const all = words[i].flatMap((w) => w.glyphs);
    for (const g of [all[0], all[all.length - 1]]) if ((m.glyph.get(g) ?? 0) > O.letterHidden) pen += 5;
    const dmax = hero ? O.heroDepthMax : O.depthMax;
    if (m.depth > dmax) pen += 3 + 10 * (m.depth - dmax);
    return { pen, inBand: m.line >= lo && m.line <= hi, clear: false, m };
  };

  // the upper group's spots: stacked up from `bottomBase`, centred on `centre` (each line kept inside the frame)
  const upperSpots = (up: number[], f: number, bottomBase: number, centre: number): Spot[] => {
    const spots: Spot[] = [];
    let y = bottomBase;
    for (const i of [...up].reverse()) {
      const size = fit[i].size * f;
      const w = (fit[i].hi - fit[i].lo) * size;
      const m = 0.03 * W;
      const c = Math.min(Math.max(centre, m + w / 2), W - m - w / 2);
      spots.unshift({ cx: c, baseline: y, size });
      y -= fit[i].l.capEm * size + gap;
    }
    return spots;
  };
  // front lines: no bigger than R13's chest sizes
  const lowerFactor = (i: number, fd: number) => {
    if (!head) return fd;
    const capFh = words[i].length === 1 ? O.frontHeroCapFh : O.frontCapFh;
    return Math.min(fd, (capFh * head.fh) / (fit[i].l.capEm * fit[i].size));
  };

  let best: { score: number; split: number; dx: number; base: number; scale: number; fu: number; fd: number } = {
    score: -Infinity,
    split: place === "below" ? 0 : n,
    dx: 0,
    base: browBase,
    scale: 1,
    fu: 1,
    fd: 1,
  };
  const all = fit.map((_, i) => i);
  const fixedSplit = place === "below" ? 0 : place === "above" || place === "behind" || moved ? n : undefined;
  const splits = fixedSplit !== undefined ? [fixedSplit] : all.map((k) => k).concat([n]);
  const searching = behindOk && place !== "above" && place !== "below" && !!cover && !!head;
  for (const k of splits) {
    const up = all.slice(0, k);
    const down = all.slice(k);
    const fd = factor(down, bottom - lowerTop);
    const lowerSmall = down.length
      ? Math.min(...down.map((i) => fit[i].l.capEm * fit[i].size * lowerFactor(i, fd)))
      : Infinity;
    // the template: the behind line (the last one up) has its bottom 0.1-0.5 fh above the face top (a hero word
    // down to 0.2 fh below it); the lines above it stack up into clear space. Then nudged: scale, sideways.
    const bases: number[] = [];
    if (searching && up.length) {
      const b1 = O.bottomAboveFace[1];
      for (let a = b1; a >= -O.heroBottomBelowFace - 1e-9; a -= O.bottomStepFh)
        if (head.fy - a * head.fh - topMargin >= O.minRoomH * H) bases.push(head.fy - a * head.fh);
    } else bases.push(browBase);
    const scales = searching && up.length ? O.scales : [1];
    const dxs: number[] = [0];
    if (searching && up.length) for (let d = O.dxStep; d <= O.dxMax + 1e-9; d += O.dxStep) dxs.push(d * W, -d * W);
    for (const base of bases)
      for (const sc of scales) {
        const fu = factor(up, base - topMargin) * sc;
        for (const dx of dxs) {
          const spots = upperSpots(up, fu, base, cx + dx);
          const smallest = Math.min(lowerSmall, ...up.map((i) => fit[i].l.capEm * fit[i].size * fu));
          if (!Number.isFinite(smallest) || smallest <= 0) continue;
          let score = (O.sizeWeight * smallest) / H;
          let inBand = 0;
          if (searching && up.length) {
            const last = up[up.length - 1];
            const spot = spots[spots.length - 1];
            const capH = fit[last].l.capEm * spot.size;
            const hero = isHero(last, capH);
            // outside the template's window (a regular line's bottom below 0.1 fh above the face; its centre off
            // 0.5-0.75 fh above the face top): out
            // the template's window is a preference (a big face high in a landscape frame leaves no room above
            // it); only the eyes are a hard limit
            const above = (head.fy - base) / head.fh;
            if (above < -O.heroBottomBelowFace - 1e-9) continue;
            if (!hero) score -= 2 * Math.max(0, O.bottomAboveFace[0] - above);
            const centre = (head.fy - (base - capH / 2)) / head.fh;
            // tight: the line crosses the head, so its window is a limit, not a preference (lower, it is behind the mouth)
            if (tight && centre < O.centreAboveFace[0] - (hero ? 0.15 : 0) - 1e-9) continue;
            score -= Math.max(0, O.centreAboveFace[0] - centre, centre - O.centreAboveFace[1]);
            up.forEach((i, j) => {
              const v = judge(i, spots[j]);
              score -= v.pen;
              if (v.inBand) inBand++;
              // the lines above the behind one stay clear
              // (tight: they cross the head too, judged like it)
              if (i !== last && !v.clear && !tight) score -= 2 + 10 * v.m.line;
            });
            // the look: a line behind the head, then lines in front
            if (inBand && down.length) score += O.lookBonus;
            score -= (0.5 * Math.abs(dx)) / W + 4 * Math.max(0, Math.abs(dx) / W - O.dxFree);
            if (process.env.STUDIO_TYPE_DEBUG === "2" && dx === 0) {
              const v = judge(last, spot);
              console.log(
                `   k=${k} above=${r2(above)} centre=${r2(centre)} sc=${sc} cap=${Math.round(capH)} line=${r2(v.m.line)} ` +
                  `words=${v.m.per.map(r2).join(",")} depth=${r2(v.m.depth)} pen=${r2(v.pen)} score=${r2(score)}`,
              );
            }
          }
          // without a search (no head, or above/below): the old rule, the most lines up that fit above the brow
          if (!searching && fixedSplit === undefined)
            score = up.length && capsAt(up, 1) > browBase - topMargin ? -k : k;
          if (score > best.score) best = { score, split: k, dx, base, scale: sc, fu, fd };
        }
      }
  }

  const split = best.split;
  const upper = all.slice(0, split);
  const lower = all.slice(split);
  for (const i of upper) fit[i].size *= best.fu;
  for (const i of lower) fit[i].size *= lowerFactor(i, best.fd);

  const out: PlacedLine[] = Array.from({ length: n });
  const placed = (i: number, s: Spot, group: "upper" | "lower"): PlacedLine => {
    const nudge = opts.nudge?.[i];
    const spot = nudge ? { ...s, cx: s.cx + nudge[0] * W, baseline: s.baseline + nudge[1] * H } : s;
    const { l, lo, hi, size } = fit[i];
    const origin = originOf(i, spot);
    return {
      size,
      xs: l.glyphs.map((g) => origin + g.x * size),
      baseline: spot.baseline,
      capH: l.capEm * size,
      inkL: origin + lo * size,
      inkR: origin + hi * size,
      group,
      behind: false,
    };
  };
  const ups = upperSpots(upper, 1, best.base, cx + best.dx);
  upper.forEach((i, j) => (out[i] = placed(i, { ...ups[j], size: fit[i].size }, "upper")));
  let y = lowerTop;
  for (const i of lower) {
    const capH = fit[i].l.capEm * fit[i].size;
    out[i] = placed(i, { cx, baseline: y + capH, size: fit[i].size }, "lower");
    y += capH + gap;
  }

  // rule 5: the upper lines go behind the person (a line in clear space is not hidden anyway)
  if (behindOk && head && place !== "above") for (const i of upper) out[i].behind = true;

  const report: LineReport[] = out.map((L, i) => {
    const text = shaped[i].text;
    if (!cover || !L.behind)
      return {
        text,
        behind: L.behind,
        hidden: 0,
        words: words[i].map((w) => ({ text: w.text, hidden: 0 })),
        depth: 0,
        letters: [],
        hero: false,
      };
    const m = measure(i, { cx: (L.inkL + L.inkR) / 2, baseline: L.baseline, size: L.size });
    const chars = Array.from(text.replace(/\s+/g, ""));
    const all = words[i].flatMap((w) => w.glyphs);
    return {
      text,
      behind: true,
      hidden: r2(m.line),
      words: words[i].map((w, k) => ({ text: w.text, hidden: r2(m.per[k]) })),
      depth: r2(m.depth),
      letters: all.flatMap((g, k) => ((m.glyph.get(g) ?? 0) > O.letterHidden ? [`${chars[k] ?? "?"}(${k + 1})`] : [])),
      hero: isHero(i, L.capH),
    };
  });
  return {
    lines: out,
    report,
    chosen: {
      split,
      base: Math.round(best.base),
      ...(head ? { aboveFace: r2((head.fy - best.base) / head.fh) } : {}),
      dx: Math.round(best.dx),
      scale: best.scale,
      score: r2(best.score),
      ...(tight ? { tight } : {}),
      ...(head ? { room: r2(room0) } : {}),
    },
    column: { x: cx - cw / 2, w: cw },
    moved,
    ...(head ? { head: { brow, chin, union: head.union } } : {}),
  };
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** A line's words: their text and glyph indexes (a space has no ink and splits them). */
function wordsOf(l: ShapedLine): { text: string; glyphs: number[] }[] {
  const texts = l.text.split(/\s+/).filter(Boolean);
  const groups: number[][] = [[]];
  l.glyphs.forEach((g, i) => {
    if (!g.ink && groups[groups.length - 1].length) groups.push([]);
    else if (g.ink) groups[groups.length - 1].push(i);
  });
  const gs = groups.filter((g) => g.length);
  return gs.map((glyphs, k) => ({ text: texts[k] ?? "", glyphs }));
}

/**
 * Foreground kinetic type (`style=front`, docs/editorial-type.md): a block of 2-4 lines in front of everything, in a
 * band over the chest, small lines and a BIG one (or two), centred. Nothing goes behind the person, so there is no
 * matte to read: the face boxes only move the block sideways and shrink it clear of the mouth. Sizes are of the frame, not
 * the face, so the look holds on a seated interview and a selfie alike. The numbers are the image-generated targets'
 * (three frames of the temporal-video intro, measured) checked against 28 interview lines of R13
 * (~/para/projects/studio-next/research/r13-occlusion-reference.md): small lines 4.6-7.4% of H, the big one 9.8-12%,
 * 1.6-2.1x the small; a gap of about a fifth of the bigger cap; the last baseline at 89.6-91% of H.
 */
export const FRONT = {
  /** the big line's cap height, of H, before the width fit; the small lines' cap, of the big line's */
  heroCapH: 0.12,
  smallOfHero: 0.56,
  /** a small line's cap stays in this range, of H (a block with no big line takes the top) */
  smallCapH: [0.045, 0.072] as [number, number],
  /** no line wider than this, of W (portrait: `maxWPortrait`) */
  maxW: 0.8,
  maxWPortrait: 0.86,
  /** between a baseline and the next cap top, of the larger of the two caps */
  gapCaps: 0.24,
  /** the last baseline, of H (portrait: above a phone's caption and UI area) */
  bottom: 0.9,
  bottomPortrait: 0.8,
  /** the widest line keeps this margin from the frame's sides, of W */
  sideMargin: 0.05,
  /** the block's top stays this far down the face box (its median over the block, of fh: under the mouth, at about
   *  the chin); it shrinks (down to `minScale`) rather than cover the mouth. A tight selfie's head bobs over most of
   *  the frame, so the chin at its lowest would shrink every block */
  clearFaceFh: 0.85,
  minScale: 0.8,
  /** of the way from the frame's centre to the face's centre that the block moves */
  followFace: 0.5,
};

/** The foreground block: `hero` lines big, the rest small, stacked up from the bottom band and centred under the face. */
export function layoutFront(
  shaped: ShapedLine[],
  hero: number[],
  faces: FaceBox[],
  W: number,
  H: number,
  nudge?: ([number, number] | undefined)[],
): BlockLayout {
  const portrait = H > W;
  const maxW = (portrait ? FRONT.maxWPortrait : FRONT.maxW) * W;
  const span = shaped.map(inkSpan);
  const isHero = (i: number) => hero.includes(i);
  const fitW = (i: number, cap: number) => Math.min(cap, (maxW / (span[i][1] - span[i][0])) * shaped[i].capEm);
  // the big lines first: their cap, then the small ones as a share of it
  const heroCaps = shaped.map((_, i) => (isHero(i) ? fitW(i, FRONT.heroCapH * H) : 0));
  const heroCap = Math.max(0, ...heroCaps);
  const smallTarget = heroCap
    ? Math.min(FRONT.smallCapH[1] * H, Math.max(FRONT.smallCapH[0] * H, FRONT.smallOfHero * heroCap))
    : FRONT.smallCapH[1] * H;
  let caps = shaped.map((_, i) => (isHero(i) ? heroCaps[i] : fitW(i, smallTarget)));

  const head = faces.length ? frozenHead(faces) : undefined;
  const bottom = (portrait ? FRONT.bottomPortrait : FRONT.bottom) * H;
  const heightOf = (cs: number[]) =>
    cs.reduce((s, c) => s + c, 0) + cs.slice(1).reduce((s, c, k) => s + FRONT.gapCaps * Math.max(c, cs[k]), 0);
  // off the face: shrink the block (as one) until its top clears the chin
  let scale = 1;
  if (head) {
    const top = median(faces.map((f) => f.y + FRONT.clearFaceFh * f.h));
    const room = bottom - top;
    const need = heightOf(caps);
    if (need > room) scale = Math.max(FRONT.minScale, room / need);
  }
  caps = caps.map((c) => c * scale);

  const widths = caps.map((c, i) => ((span[i][1] - span[i][0]) * c) / shaped[i].capEm);
  const widest = Math.max(...widths);
  const m = FRONT.sideMargin * W;
  const want = head ? W / 2 + FRONT.followFace * (head.cx - W / 2) : W / 2;
  const cx = Math.min(Math.max(want, m + widest / 2), W - m - widest / 2);

  const lines: PlacedLine[] = Array.from({ length: shaped.length });
  let baseline = bottom;
  for (let i = shaped.length - 1; i >= 0; i--) {
    const size = caps[i] / shaped[i].capEm;
    const [nx, ny] = nudge?.[i] ?? [0, 0];
    const origin = cx + nx * W - ((span[i][0] + span[i][1]) / 2) * size;
    lines[i] = {
      size,
      xs: shaped[i].glyphs.map((g) => origin + g.x * size),
      baseline: baseline + ny * H,
      capH: caps[i],
      inkL: origin + span[i][0] * size,
      inkR: origin + span[i][1] * size,
      group: "lower",
      behind: false,
    };
    if (i > 0) baseline -= caps[i] + FRONT.gapCaps * Math.max(caps[i], caps[i - 1]);
  }
  return {
    lines,
    report: shaped.map((l) => ({
      text: l.text,
      behind: false,
      hidden: 0,
      words: wordsOf(l).map((w) => ({ text: w.text, hidden: 0 })),
      depth: 0,
      letters: [],
      hero: false,
    })),
    chosen: { split: 0, base: Math.round(bottom), dx: Math.round(cx - W / 2), scale: r2(scale), score: 0 },
    column: { x: cx - widest / 2, w: widest },
    ...(head ? { head: { brow: head.brow, chin: head.chin, union: head.union } } : {}),
  };
}
