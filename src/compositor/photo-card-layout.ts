// Photo cards, the layout (docs/photo-cards.md): where a card's big lines go on its photo, once per card, in card
// space (the frame's pixels with the camera at rest). The lines marked behind sit where the person's matte clips
// them (the raised arms, the top of the head) and the rest go in front, staggered, clear of the face, as Diary of
// a CEO's name cards do (TYSON behind the raised arm with its O hidden, FURY in front over the chest).
//
// Pure: the matte comes in as a coverage grid over card space (./photo-card.ts cardGrid, stamped at compile), the
// metrics from the renderer's own shaper (`studio-render --shape`, as editorial type's: ./type-shape.ts).
import type { PlacedLine, ShapedLine } from "./type-layout";
import type { Rect } from "./types";

/** The person over card space: w×h cells of `cell` px, 0-255 coverage. */
export interface CardCoverage {
  w: number;
  h: number;
  cell: number;
  px: Uint8Array;
}

/**
 * The numbers, one place. Measured on DOAC's TYSON / FURY and ANTHONY / JOSHUA cards (GfzOnhAAk48, 11.5-16.4 s;
 * ~/sandbox/studio-next/reference/occlusion-reel clips 8-9): each name about half the frame wide, cap height
 * 8-14% of the height, the second line set off sideways by 5-20% of the width; the behind line 9-26% hidden, one
 * interior letter at most gone (TYSON's O, ANTHONY's H, JOSHUA's U), the first and last letters always seen.
 */
export const CARD = {
  /** cap height, of H: tried from big to small (TYSON's is 14% with the frame pushed in) */
  capMax: 0.24,
  capMin: 0.08,
  capStep: 0.01,
  /** a line's ink at most this of W (a big= line: `widthBig`); TYSON is 55%, FURY 60% */
  widthMax: 0.6,
  widthBig: 0.72,
  /** a line's ink this wide, of W, scores best: the references' half-frame names */
  widthAim: 0.55,
  /** kept this far inside what the camera shows all through its move, of W at the sides and of H at the top and
   *  bottom: title-safe */
  margin: 0.05,
  /** a behind line's ink hidden by the person: the window (references 9-26%) and the aim */
  hidden: [0.08, 0.28] as [number, number],
  hiddenAim: 0.16,
  /** and at least this hidden at every instant of the hold, so the person stays in front of it */
  hiddenHold: 0.06,
  /** a letter more than this covered is lost: at most one a word, never its first or last */
  letterHidden: 0.5,
  /** and no letter is covered more than this at any instant of the hold, so the word still reads (a blind judge
   *  read MONSTER with its E mostly behind the head as "MONST R", and TRAIL as "TR IL" and ADAM as "A DAM" once the
   *  drift had slid the head across them); a card with no such placement falls back (photo-card.ts FALLBACKS) */
  letterGone: 0.4,
  /** and no quarter of a letter's box (cap band, halved each way) more than this: past it the letter reads as
   *  another (R as P, L as I) */
  quarterGone: 0.7,
  /** past this, a letter's worst cover over the hold costs: the less of a letter hidden, the better it reads */
  letterAim: 0.35,
  /** occlude=bold, TYSON's O: one interior letter of a word of `boldMinLetters`+ may go to `boldGone`, every
   *  other letter under `boldOthers` */
  boldGone: 0.9,
  boldOthers: 0.3,
  boldMinLetters: 5,
  /** the line's first and last letters are covered at most this much: the word's ends always read */
  endMax: 0.25,
  /** a front line may cover this much of the face box (grown by `faceGrow`) at most */
  faceMax: 0.04,
  faceGrow: 0.12,
  /** the gap from one baseline to the next, in caps: at least, and beyond this it costs */
  gapMin: 1.25,
  gapFree: 2.4,
  gapMax: 6,
  /** a line may shrink to this much of the block's cap to fit the width */
  shrinkMin: 0.55,
  /** the sideways stagger between consecutive lines that reads as the reference's, of W */
  stagger: [0.04, 0.24] as [number, number],
  /** the block's middle is pulled towards the person's middle and, by this share, the frame's (TYSON / FURY sit
   *  across the middle; a person right of centre took the block with them) */
  centre: 0.5,
  /** what a front line above the chin costs (a line over the chest reads as the references' do) */
  aboveFaceCost: 4,
  /** the near layer over any line: no letter more than `nearLetter` under it, no quarter of one more than
   *  `nearQuarter` (its leaves are drawn opaque where the mask is soft, so it hides more than its mean says: a
   *  blind look read RUNNERS as "R JNNERS" at the person's limits) */
  nearLetter: 0.25,
  nearQuarter: 0.45,
  /** a front line crossed by the near layer: worth up to `nearAim` of its box, costly past `nearMax` */
  nearBonus: 16,
  nearAim: 0.25,
  nearMax: 0.4,
  /** the search grid, of W and H */
  stepX: 0.02,
  stepY: 0.01,
  /** candidates kept per line (a beam) */
  beam: 6,
};

/** Card space at one layer → card space at another, at one instant of the hold: p → s·p + (x, y). */
export interface Affine {
  s: number;
  x: number;
  y: number;
}

/** One instant of the hold: where a line at rest lands in the person's rest space (`back`: a line behind, `front`:
 *  a line in front) and in the near layer's (`near`: a line in front, `nearBack`: a line behind). The layout's rules
 *  hold at every one. */
export interface HoldInstant {
  back: Affine;
  front: Affine;
  near: Affine;
  nearBack: Affine;
}

const mapA = (a: Affine, r: Rect): Rect => ({ x: a.s * r.x + a.x, y: a.s * r.y + a.y, w: a.s * r.w, h: a.s * r.h });
const IDENTITY: Affine = { s: 1, x: 0, y: 0 };

export interface CardLayout {
  lines: PlacedLine[];
  /** per line, how much of its ink the person hides (behind lines), and its letters more than half hidden */
  report: { text: string; behind: boolean; hidden: number; letters: string[]; worst: number }[];
  /** the cap height chosen, px */
  capH: number;
  /** no placement met the rules: the lines are stacked in the middle, in front */
  fallback?: boolean;
}

/** Summed-area table of the grid, for the mean coverage of a rect. */
function table(c: CardCoverage): Float64Array {
  const t = new Float64Array((c.w + 1) * (c.h + 1));
  for (let y = 0; y < c.h; y++) {
    let row = 0;
    for (let x = 0; x < c.w; x++) {
      row += c.px[y * c.w + x] / 255;
      t[(y + 1) * (c.w + 1) + x + 1] = t[y * (c.w + 1) + x + 1] + row;
    }
  }
  return t;
}

/** Mean coverage of a rect (card px), by whole cells; outside the grid counts as uncovered. */
function meanOf(c: CardCoverage, t: Float64Array, r: Rect): number {
  const x0 = Math.max(0, Math.round(r.x / c.cell));
  const y0 = Math.max(0, Math.round(r.y / c.cell));
  const x1 = Math.min(c.w, Math.max(x0 + 1, Math.round((r.x + r.w) / c.cell)));
  const y1 = Math.min(c.h, Math.max(y0 + 1, Math.round((r.y + r.h) / c.cell)));
  const cells = Math.max(1, Math.round(r.w / c.cell)) * Math.max(1, Math.round(r.h / c.cell));
  if (x1 <= x0 || y1 <= y0) return 0;
  const W1 = c.w + 1;
  const sum = t[y1 * W1 + x1] - t[y0 * W1 + x1] - t[y1 * W1 + x0] + t[y0 * W1 + x0];
  return Math.min(1, sum / cells);
}

const overlapFrac = (a: Rect, b: Rect): number => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.max(1, b.w * b.h) : 0;
};

/** The words of a shaped line, as glyph indexes (spaces split them). */
function wordsOf(s: ShapedLine): number[][] {
  const out: number[][] = [[]];
  s.glyphs.forEach((g, i) => {
    if (!g.ink) {
      if (out[out.length - 1].length) out.push([]);
    } else out[out.length - 1].push(i);
  });
  return out.filter((w) => w.length);
}

function inkSpanEm(s: ShapedLine): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const g of s.glyphs)
    if (g.ink) {
      lo = Math.min(lo, g.x + g.ink[0]);
      hi = Math.max(hi, g.x + g.ink[0] + g.ink[2]);
    }
  return lo < hi ? [lo, hi] : [0, 1];
}

interface Cand {
  line: PlacedLine;
  hidden: number;
  letters: string[];
  /** the most of any letter the person hides, over the hold */
  worst: number;
  score: number;
}

/**
 * Lay out a card's lines in card space (W×H). `behind[i]`: line i goes behind the person. `visible` is the part of
 * card space the camera shows all through its move; `face` and `person` are boxes in card space (or none).
 */
export function layoutCard(
  shaped: ShapedLine[],
  behind: boolean[],
  cov: CardCoverage | undefined,
  o: {
    W: number;
    H: number;
    visible: Rect;
    face?: Rect;
    person?: Rect;
    nudge?: ([number, number] | undefined)[];
    /** each line's size against the others (a big surname: 1.4) */
    scale?: number[];
    /** no smaller than this: the widest line's ink at least this of W (a fallback pass lowers it) */
    minWidth?: number;
    /** the near layer's coverage, when the photo has one: a front line crossed by a little of it scores better */
    near?: CardCoverage;
    /** occlude=bold: one interior letter of a long behind word may be all but gone (CARD.boldGone) */
    bold?: boolean;
    /** no letter of a behind word covered more than this (default CARD.letterGone; a freeze card's is lower) */
    letterGone?: number;
    /** kept this far inside `visible`, of W and of H (default CARD.margin) */
    margin?: number;
    /** the smallest cap height tried, of the short side (default CARD.capMin) */
    capMin?: number;
    /** the hold's instants (HoldInstant): the letters' rules hold at each, not only at rest */
    hold?: HoldInstant[];
  },
): CardLayout {
  const { W, H } = o;
  const t = cov ? table(cov) : undefined;
  const coverOf = (r: Rect) => (cov && t ? meanOf(cov, t, r) : 0);
  const nt = o.near ? table(o.near) : undefined;
  const nearOf = (r: Rect) => (o.near && nt ? meanOf(o.near, nt, r) : 0);
  // title-safe: the margin of the width at the sides, of the height at the top and bottom
  const mx = (o.margin ?? CARD.margin) * W;
  const my = (o.margin ?? CARD.margin) * H;
  const vis = { x: o.visible.x + mx, y: o.visible.y + my, w: o.visible.w - 2 * mx, h: o.visible.h - 2 * my };
  const face = o.face && {
    x: o.face.x - CARD.faceGrow * o.face.w,
    y: o.face.y - CARD.faceGrow * o.face.h,
    w: o.face.w * (1 + 2 * CARD.faceGrow),
    h: o.face.h * (1 + 2 * CARD.faceGrow),
  };
  const personCx = o.person ? o.person.x + o.person.w / 2 : W / 2;

  /** Line i placed with cap `capH`, its ink's left edge at x and its baseline at y; scored, or undefined. */
  const place = (i: number, capH: number, x: number, y: number, prev?: Cand): Cand | undefined => {
    const s = shaped[i];
    const size = capH / s.capEm;
    const [lo, hi] = inkSpanEm(s);
    const left = x - lo * size;
    const xs = s.glyphs.map((g) => left + g.x * size);
    const ink: Rect = { x, y: y - capH, w: (hi - lo) * size, h: capH };
    if (ink.x < vis.x || ink.x + ink.w > vis.x + vis.w || ink.y < vis.y || y > vis.y + vis.h) return undefined;
    const line: PlacedLine = {
      size,
      xs,
      baseline: y,
      capH,
      inkL: ink.x,
      inkR: ink.x + ink.w,
      group: "upper",
      behind: behind[i],
    };
    let score = 30 * (capH / H) - 8 * Math.abs(ink.w / W - CARD.widthAim * (o.scale?.[i] ?? 1));
    const glyphBox = (k: number): Rect | undefined => {
      const g = s.glyphs[k];
      return g.ink ? { x: xs[k] + g.ink[0] * size, y: y - capH, w: g.ink[2] * size, h: capH } : undefined;
    };
    // the glyphs' cover: the cap band over each letter's ink, at rest and at each instant of the hold, where the
    // person has slid across the line behind (or a line in front over the face and the near layer)
    const at = (a: Affine) =>
      s.glyphs.map((_, k) => {
        const b = glyphBox(k);
        return b ? coverOf(mapA(a, b)) : 0;
      });
    const glyphCover = at(IDENTITY);
    const holdCovers = behind[i] ? (o.hold ?? []).map((h) => at(h.back)) : [];
    // a letter is lost when one of its quarters is, whatever its whole: an R without its leg reads P, an L
    // without its foot I (a blind judge read TRAIL with the R's leg behind the head as "TPAIL")
    const quarterLost = (k: number, a: Affine, of: (r: Rect) => number, most = CARD.quarterGone) => {
      const b = glyphBox(k);
      if (!b) return false;
      const q = mapA(a, b);
      const hw = q.w / 2;
      const hh = q.h / 2;
      for (const [dx, dy] of [
        [0, 0],
        [hw, 0],
        [0, hh],
        [hw, hh],
      ])
        if (of({ x: q.x + dx, y: q.y + dy, w: hw, h: hh }) > most) return true;
      return false;
    };
    // the worst each letter gets, over the hold
    const worst = glyphCover.map((c, k) => Math.max(c, ...holdCovers.map((hc) => hc[k])));
    // how much of the line's ink the person hides: at rest, and the least over the hold (a line behind keeps
    // reading as behind all the way, not only at rest)
    const hiddenOf = (cover: number[]) => {
      let area = 0;
      let hiddenArea = 0;
      s.glyphs.forEach((g, k) => {
        if (!g.ink) return;
        area += g.ink[2];
        hiddenArea += g.ink[2] * cover[k];
      });
      return area ? hiddenArea / area : 0;
    };
    const hidden = hiddenOf(glyphCover);
    const leastHidden = Math.min(hidden, ...holdCovers.map(hiddenOf));
    const letters: string[] = [];
    const inked = s.glyphs.map((g, k) => (g.ink ? k : -1)).filter((k) => k >= 0);
    // the near layer is drawn over every line: it may cross a word's middle, never hide its ends
    if (o.near) {
      // the near layer is drawn over every line: it may cross a letter, never hide a word's ends or any letter's
      // identity, at rest or at any instant of the hold (the leaves move ahead of every line)
      for (const a of [IDENTITY, ...(o.hold ?? []).map((h) => (behind[i] ? h.nearBack : h.near))]) {
        const glyphNear = (k: number) => {
          const b = glyphBox(k);
          return b ? nearOf(mapA(a, b)) : 0;
        };
        for (const w of wordsOf(s)) {
          if (glyphNear(w[0]) > CARD.endMax || glyphNear(w[w.length - 1]) > CARD.endMax) return undefined;
          if (w.some((k) => glyphNear(k) > CARD.nearLetter || quarterLost(k, a, nearOf, CARD.nearQuarter)))
            return undefined;
        }
      }
    }

    if (behind[i]) {
      if (hidden < CARD.hidden[0] || hidden > CARD.hidden[1] || leastHidden < CARD.hiddenHold) return undefined;
      for (const cover of [glyphCover, ...holdCovers]) {
        if (cover[inked[0]] > CARD.endMax || cover[inked[inked.length - 1]] > CARD.endMax) return undefined;
        for (const w of wordsOf(s)) {
          if (o.bold && w.length >= CARD.boldMinLetters) {
            // bold: one interior letter up to boldGone, the rest under boldOthers (TYSON's O)
            const order = [...w].sort((a, b) => cover[b] - cover[a]);
            if (cover[order[0]] > CARD.boldGone || (order[1] !== undefined && cover[order[1]] > CARD.boldOthers))
              return undefined;
          } else if (w.some((k) => cover[k] > (o.letterGone ?? CARD.letterGone))) return undefined;
          // one letter of a word at most is lost, never its first or last
          const lost = w.filter((k) => cover[k] > CARD.letterHidden);
          if (lost.length > 1 || lost.includes(w[0]) || lost.includes(w[w.length - 1])) return undefined;
        }
      }
      // no letter loses a quarter to the person, at rest or over the hold (occlude=bold's one letter aside)
      for (const a of [IDENTITY, ...(o.hold ?? []).map((h) => h.back)])
        for (const w of wordsOf(s))
          if (!(o.bold && w.length >= CARD.boldMinLetters) && w.some((k) => quarterLost(k, a, coverOf)))
            return undefined;
      score += 10 - 40 * Math.abs(hidden - CARD.hiddenAim) + 3 * (1 - y / H);
      // the most any letter is covered, at its worst over the hold: the less, the better the word reads
      if (!o.bold) score -= 12 * Math.max(0, Math.max(...inked.map((k) => worst[k])) - CARD.letterAim);
      // the head or the raised arms clip it from below, as TYSON's: its middle above the face's middle
      if (o.face && y - capH / 2 > o.face.y + o.face.h / 2) score -= 4;
    } else {
      const onFace = face
        ? Math.max(...[IDENTITY, ...(o.hold ?? []).map((h) => h.front)].map((a) => overlapFrac(mapA(a, ink), face)))
        : 0;
      if (onFace > CARD.faceMax) return undefined;
      score += 5 + 2 * Math.min(hidden, 0.5);
      // crossed by the near layer, as FURY by the crowd's heads: a little reads as depth, a lot hides the word
      const nc = nearOf(ink);
      score += CARD.nearBonus * Math.min(nc, CARD.nearAim) - 2 * CARD.nearBonus * Math.max(0, nc - CARD.nearMax);
      // a front line under the face, over the chest (FURY), rather than over the hair
      if (o.face && ink.y < o.face.y + o.face.h * 0.9) score -= CARD.aboveFaceCost;
    }
    inked.forEach((k) => {
      if (worst[k] > CARD.letterHidden) letters.push(`${s.text[k] ?? "?"}(${k + 1})`);
    });
    if (prev) {
      const gap = (y - prev.line.baseline) / Math.max(capH, prev.line.capH);
      if (gap < CARD.gapMin) return undefined;
      score -= Math.max(0, gap - CARD.gapFree);
      const dx = Math.abs((ink.x + ink.w / 2 - (prev.line.inkL + prev.line.inkR) / 2) / W);
      score += dx >= CARD.stagger[0] && dx <= CARD.stagger[1] ? 2 : -2 * Math.max(0, dx - CARD.stagger[1]) * 10;
    }
    return { line, hidden, letters, worst: Math.max(0, ...inked.map((k) => worst[k])), score };
  };

  // the caps were measured as shares of a landscape frame's height; a portrait frame's height is 1.8× its width, so
  // there they are shares of the short side (else no line fits the width at any size tried)
  const unit = Math.min(W, H);
  for (let cap = CARD.capMax; cap >= (o.capMin ?? CARD.capMin) - 1e-9; cap -= CARD.capStep) {
    const capH = cap * unit;
    // a line too wide at this size shrinks on its own (GORDON BELL under ADAM), down to `shrinkMin` of it
    const capOf = (i: number) => {
      const [lo, hi] = inkSpanEm(shaped[i]);
      const wmax = (o.scale?.[i] ?? 1) > 1 ? CARD.widthBig : CARD.widthMax;
      return Math.min(capH * (o.scale?.[i] ?? 1), (wmax * W * shaped[i].capEm) / (hi - lo));
    };
    if (shaped.some((_, i) => capOf(i) < CARD.shrinkMin * capH * (o.scale?.[i] ?? 1))) continue;
    if (o.minWidth !== undefined) {
      const widest = Math.max(
        ...shaped.map((s, i) => {
          const [lo, hi] = inkSpanEm(s);
          return ((hi - lo) * capOf(i)) / s.capEm;
        }),
      );
      if (widest < o.minWidth * W) break;
    }
    let beams: { lines: Cand[]; score: number }[] = [{ lines: [], score: 0 }];
    for (let i = 0; i < shaped.length; i++) {
      const next: { lines: Cand[]; score: number }[] = [];
      for (const b of beams) {
        const prev = b.lines[b.lines.length - 1];
        const ci = capOf(i);
        const y0 = prev ? prev.line.baseline + CARD.gapMin * Math.max(ci, prev.line.capH) : vis.y + ci;
        const y1 = prev ? Math.min(vis.y + vis.h, prev.line.baseline + CARD.gapMax * ci) : vis.y + vis.h;
        const found: Cand[] = [];
        for (let y = y0; y <= y1; y += CARD.stepY * H)
          for (let x = vis.x; x <= vis.x + vis.w; x += CARD.stepX * W) {
            const c = place(i, ci, x, y, prev);
            if (c) found.push(c);
          }
        found.sort((a, b2) => b2.score - a.score);
        for (const c of found.slice(0, CARD.beam)) next.push({ lines: [...b.lines, c], score: b.score + c.score });
      }
      next.sort((a, b2) => b2.score - a.score);
      beams = next.slice(0, CARD.beam);
      if (!beams.length) break;
    }
    const best = beams
      .filter((b) => b.lines.length === shaped.length)
      .map((b) => {
        // the block centred on the person, as the references are
        const l = Math.min(...b.lines.map((c) => c.line.inkL));
        const r = Math.max(...b.lines.map((c) => c.line.inkR));
        const aim = personCx + (W / 2 - personCx) * CARD.centre;
        return { ...b, score: b.score - (6 * Math.abs((l + r) / 2 - aim)) / W };
      })
      .sort((a, b2) => b2.score - a.score)[0];
    if (best) return finish(best.lines, capH);
  }

  // nothing met the rules: stacked in the middle of what is shown, every line in front, the widest within
  // `widthMax` of what is shown
  const widestEm = Math.max(...shaped.map((s) => (inkSpanEm(s)[1] - inkSpanEm(s)[0]) / s.capEm));
  const capH = Math.min(CARD.capMin * 1.6 * unit, (CARD.widthMax * vis.w) / widestEm);
  const lines = shaped.map((s, i) => {
    const size = capH / s.capEm;
    const [lo, hi] = inkSpanEm(s);
    const x = vis.x + (vis.w - (hi - lo) * size) / 2;
    const y = vis.y + vis.h / 2 + (i - (shaped.length - 1) / 2) * 1.4 * capH + capH / 2;
    return {
      line: {
        size,
        xs: s.glyphs.map((g) => x - lo * size + g.x * size),
        baseline: y,
        capH,
        inkL: x,
        inkR: x + (hi - lo) * size,
        group: "upper" as const,
        behind: false,
      },
      hidden: 0,
      letters: [],
      worst: 0,
      score: 0,
    };
  });
  return { ...finish(lines, capH), fallback: true };

  function finish(cands: Cand[], capH: number): CardLayout {
    const lines = cands.map((c, i) => {
      const n = o.nudge?.[i];
      if (!n) return c.line;
      const dx = n[0] * W;
      const dy = n[1] * H;
      return {
        ...c.line,
        xs: c.line.xs.map((x) => x + dx),
        baseline: c.line.baseline + dy,
        inkL: c.line.inkL + dx,
        inkR: c.line.inkR + dx,
      };
    });
    return {
      lines,
      capH,
      report: cands.map((c, i) => ({
        text: shaped[i].text,
        behind: c.line.behind,
        hidden: c.hidden,
        letters: c.letters,
        worst: c.worst,
      })),
    };
  }
}
