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
}

export interface BlockLayout {
  lines: PlacedLine[];
  report: LineReport[];
  /** the placement the search chose: lines up, the upper group's shift (px) and scale */
  chosen: { split: number; dx: number; dy: number; scale: number; score: number };
  /** what it was placed around, for a debug overlay */
  head?: { brow: number; chin: number; union: Rect };
  column: { x: number; w: number };
  /** the face moved too much over the block: everything is in front, above */
  moved?: boolean;
}

export const RULES = {
  /** column width, of the frame's width; landscape also keeps it within this many face widths */
  columnFrac: 0.75,
  columnFaces: 2.6,
  /** a block that goes behind the head: a wider column, so the head clips its lines rather than hiding them */
  columnFracBehind: 0.9,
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
 * How much of a behind line the person may hide, measured on the person's matte over the block (./type-matte.ts:
 * `samples` frames of its lifetime on a `cellPx` grid), the worst frame counting. One place for these: they are to
 * be calibrated on real examples.
 */
export const OCCLUSION = {
  samples: 6,
  cellPx: 10,
  /** a behind line's ink hidden, the band aimed for; occlude=more|less moves it */
  band: { normal: [0.15, 0.4], more: [0.3, 0.55], less: [0.05, 0.25] } as Record<string, [number, number]>,
  /** no word hidden more than this */
  wordMax: 0.5,
  /** the key word (a line's longest) keeps its first letters: these glyphs hidden at most this */
  keyLeadGlyphs: 2,
  keyLeadMax: 0.25,
  /** a line hidden less than this is in clear space (above the head, beside it): no band */
  clear: 0.03,
  /** the search: the upper group's bottom baseline moved down by these (of H), scaled by these, shifted by dx steps */
  dys: [0, 0.04, 0.08, 0.12],
  scales: [1, 0.9, 0.8],
  dxStep: 0.04,
  dxMax: 0.32,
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
  const topMargin = (portrait ? RULES.topMarginPortrait : RULES.topMarginLandscape) * H;
  const bottom = (portrait ? RULES.bottomPortrait : RULES.bottomLandscape) * H;
  const gap = RULES.lineGapFrac * H;

  // rule 3: one column, every line fitted to it
  const wide = behindOk && place !== "above" && place !== "below";
  let cw = (wide ? RULES.columnFracBehind : RULES.columnFrac) * W;
  let cx = W / 2;
  if (!portrait && head) {
    cw = Math.min(cw, (wide ? RULES.columnFacesBehind : RULES.columnFaces) * head.faceW);
    const m = 0.04 * W;
    cx = Math.min(Math.max(head.cx, m + cw / 2), W - m - cw / 2);
  }
  const fit = shaped.map((l) => {
    const [lo, hi] = inkSpan(l);
    let size = cw / (hi - lo);
    size = Math.min(size, (RULES.capMaxFrac * H) / l.capEm);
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
  const lowerTop = chin + (portrait ? RULES.collarDrop : RULES.collarDropLandscape) * faceH;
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
  const band = OCCLUSION.band[opts.occlude ?? "normal"];

  /** where a line sits: centre x, baseline, size */
  interface Spot {
    cx: number;
    baseline: number;
    size: number;
  }
  const originOf = (i: number, s: Spot) => s.cx - ((fit[i].lo + fit[i].hi) / 2) * s.size;
  /** a line's hidden fraction (whole, per word, the key word's lead) at its worst frame */
  const measure = (i: number, s: Spot) => {
    const o = originOf(i, s);
    const all = words[i].flatMap((w) => w.glyphs);
    const line = Math.max(...hiddenIn(glyphRects(i, o, s.size, s.baseline, all)));
    const per = words[i].map((w) => Math.max(...hiddenIn(glyphRects(i, o, s.size, s.baseline, w.glyphs))));
    const key = words[i].reduce((b, w, k) => (w.text.length > words[i][b].text.length ? k : b), 0);
    const lead = words[i][key]
      ? Math.max(
          ...hiddenIn(glyphRects(i, o, s.size, s.baseline, words[i][key].glyphs.slice(0, OCCLUSION.keyLeadGlyphs))),
        )
      : 0;
    return { line, per, lead };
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

  let best: { score: number; split: number; dx: number; dy: number; scale: number; fu: number; fd: number } = {
    score: -Infinity,
    split: place === "below" ? 0 : n,
    dx: 0,
    dy: 0,
    scale: 1,
    fu: 1,
    fd: 1,
  };
  const all = fit.map((_, i) => i);
  const fixedSplit = place === "below" ? 0 : place === "above" || place === "behind" || moved ? n : undefined;
  const splits = fixedSplit !== undefined ? [fixedSplit] : all.map((k) => k).concat([n]);
  const searching = behindOk && place !== "above" && place !== "below" && !!cover;
  for (const k of splits) {
    const up = all.slice(0, k);
    const down = all.slice(k);
    const fd = factor(down, bottom - lowerTop);
    const lowerSmall = down.length ? Math.min(...down.map((i) => fit[i].l.capEm * fit[i].size * fd)) : Infinity;
    const dys = searching && up.length ? OCCLUSION.dys : [0];
    const scales = searching && up.length ? OCCLUSION.scales : [1];
    const dxs: number[] = [0];
    if (searching && up.length)
      for (let d = OCCLUSION.dxStep; d <= OCCLUSION.dxMax + 1e-9; d += OCCLUSION.dxStep) dxs.push(d * W, -d * W);
    for (const dyF of dys)
      for (const sc of scales) {
        const bottomBase = browBase + dyF * H;
        const fu = factor(up, bottomBase - topMargin) * sc;
        for (const dx of dxs) {
          const spots = upperSpots(up, fu, bottomBase, cx + dx);
          const smallest = Math.min(lowerSmall, ...up.map((i) => fit[i].l.capEm * fit[i].size * fu));
          if (!Number.isFinite(smallest)) continue;
          let score = (10 * smallest) / H;
          let inBand = 0;
          if (searching)
            up.forEach((i, j) => {
              const m = measure(i, spots[j]);
              if (m.line > OCCLUSION.clear) {
                score -= 8 * Math.max(0, band[0] - m.line, m.line - band[1]);
                if (m.line >= band[0] && m.line <= band[1]) inBand++;
              }
              for (const w of m.per) if (w > OCCLUSION.wordMax) score -= 2 + 20 * (w - OCCLUSION.wordMax);
              if (m.lead > OCCLUSION.keyLeadMax) score -= 1 + 10 * (m.lead - OCCLUSION.keyLeadMax);
            });
          // the look: a line behind the head, then lines in front
          if (searching && inBand && down.length) score += 1;
          score -= (0.5 * Math.abs(dx)) / W + 0.5 * dyF;
          // without a search (no head, or above/below): the old rule, the most lines up that fit above the brow
          if (!searching && fixedSplit === undefined)
            score = up.length && capsAt(up, 1) > browBase - topMargin ? -k : k;
          if (score > best.score) best = { score, split: k, dx, dy: dyF * H, scale: sc, fu, fd };
        }
      }
  }

  const split = best.split;
  const upper = all.slice(0, split);
  const lower = all.slice(split);
  for (const i of upper) fit[i].size *= best.fu;
  for (const i of lower) fit[i].size *= best.fd;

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
  const ups = upperSpots(upper, 1, browBase + best.dy, cx + best.dx);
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
    const m = cover
      ? measure(i, { cx: (L.inkL + L.inkR) / 2, baseline: L.baseline, size: L.size })
      : { line: 0, per: words[i].map(() => 0), lead: 0 };
    return {
      text: shaped[i].text,
      behind: L.behind,
      hidden: r2(L.behind ? m.line : 0),
      words: words[i].map((w, k) => ({ text: w.text, hidden: r2(L.behind ? m.per[k] : 0) })),
    };
  });
  return {
    lines: out,
    report,
    chosen: { split, dx: Math.round(best.dx), dy: Math.round(best.dy), scale: best.scale, score: r2(best.score) },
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
