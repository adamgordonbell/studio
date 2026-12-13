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
  /** a behind line's ink hidden by the person: the window and the aim. DOAC's are 9-26%; a third is the most a
   *  word keeps reading at (`read.word`), and depth is the point of the card, so the aim is the references' upper half */
  hidden: [0.1, 0.33] as [number, number],
  hiddenAim: 0.2,
  /** and at least this hidden at every instant of the hold, so the person stays in front of it */
  hiddenHold: 0.06,
  /** a letter more than this covered is reported as lost (CardLayout.report) */
  letterHidden: 0.5,
  /** Readable, the floor (not the target), at rest and at every instant of the hold, for what hides a word: the
   *  person (a line behind) and the near layer's leaves (any line), together. A card with no such placement falls
   *  back (photo-card.ts FALLBACKS). */
  read: {
    /** no word more than this of its ink hidden: about a third, DOAC's level */
    word: 0.34,
    /** no letter more than this hidden, nor either top quarter of it (the cap band halved each way) more than
     *  `top`: a capital reads from its top, so an R or a D the head rises into from below still reads, and one it
     *  takes the bowl of does not (blind judges read TRAIL as "TAIL" and ADAM as "A_AM" past it) */
    letter: 0.55,
    top: 0.5,
    /** but one interior letter of a word may go further, to `lost`, and in a word of `long`+ letters to
     *  `lostLong`, a trace of it left (DOAC's TYSON's S under the arm). A letter gone entirely reads as another
     *  word (a blind judge read MONSTER without its S as "MONTER"), so only occlude=bold takes one to `bold`, in a
     *  word of 4+ (TYSON's O) */
    lost: 0.65,
    lostLong: 0.85,
    long: 5,
    bold: 1,
    /** a word's first and last letters at most this hidden: its ends always read */
    end: 0.25,
    /** the near layer's mean cover counts this much more: its leaves are drawn opaque where the mask is soft, so
     *  they hide more than their mean says (a blind look read RUNNERS as "_UNNERS" with leaves across its R) */
    near: 1.3,
  },
  /** past this, a letter's worst cover over the hold costs a little: of two placements as deep, the clearer */
  letterAim: 0.5,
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
  /** a front line crossed by the near layer: worth up to `nearAim` of its box, costly past `nearMax` */
  nearBonus: 16,
  nearAim: 0.25,
  nearMax: 0.4,
  /** depth staging (stage=, photo-card.ts STAGE): the line behind set smaller and further off sideways than the
   *  line in front, as if it stood further back. DOAC's TYSON sits over the boxer's head, FURY 20% of the width to
   *  the right; ANTHONY / JOSHUA 11%. The stagger it prefers, of W, and what a staged line behind is worth for each
   *  share of its cap the head or shoulders rise into from below (TYSON's head takes the bottom third of the S and
   *  the O), so it reads as standing behind them rather than beside them */
  stageStagger: [0.08, 0.3] as [number, number],
  stageClip: 6,
  /** the search grid, of W and H */
  stepX: 0.02,
  stepY: 0.01,
  /** candidates kept per line (a beam) */
  beam: 6,
};

/** The readable floor's numbers (CARD.read). */
export type Readable = typeof CARD.read;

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
    /** occlude=bold: one interior letter of a word of 4+ may go entirely (CARD.read.bold) */
    bold?: boolean;
    /** the readable floor (default CARD.read; a freeze card's is stricter) */
    read?: Readable;
    /** kept this far inside `visible`, of W and of H (default CARD.margin) */
    margin?: number;
    /** the smallest cap height tried, of the short side (default CARD.capMin) */
    capMin?: number;
    /** the hold's instants (HoldInstant): the letters' rules hold at each, not only at rest */
    hold?: HoldInstant[];
    /** depth staging: the lines behind set this much of the biggest line in front, a wider stagger, and the line
     *  behind clipped from below (CARD.stage*); 1 or none is off */
    stage?: number;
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
    // a letter's cover by `of` (the person, the near layer) at one instant: the cap band over its ink (`all`), or one
    // of its top quarters
    const at = (a: Affine, of: (r: Rect) => number, part: "all" | "tl" | "tr" = "all") =>
      s.glyphs.map((_, k) => {
        const b = glyphBox(k);
        if (!b) return 0;
        const q = part === "all" ? b : { x: b.x + (part === "tr" ? b.w / 2 : 0), y: b.y, w: b.w / 2, h: b.h / 2 };
        return of(mapA(a, q));
      });
    const glyphCover = at(IDENTITY, coverOf);
    const holdCovers = behind[i] ? (o.hold ?? []).map((h) => at(h.back, coverOf)) : [];
    // the worst each letter gets, over the hold
    const worst = glyphCover.map((c, k) => Math.max(c, ...holdCovers.map((hc) => hc[k])));
    // how much of the line's ink the person hides: at rest, and the least over the hold (a line behind keeps
    // reading as behind all the way, not only at rest)
    const hiddenOf = (cover: number[], ks = s.glyphs.map((_, k) => k)) => {
      let area = 0;
      let hiddenArea = 0;
      for (const k of ks) {
        const g = s.glyphs[k];
        if (!g.ink) continue;
        area += g.ink[2];
        hiddenArea += g.ink[2] * cover[k];
      }
      return area ? hiddenArea / area : 0;
    };
    const hidden = hiddenOf(glyphCover);
    const leastHidden = Math.min(hidden, ...holdCovers.map((c) => hiddenOf(c)));
    const letters: string[] = [];
    const inked = s.glyphs.map((g, k) => (g.ink ? k : -1)).filter((k) => k >= 0);
    if (behind[i] && (hidden < CARD.hidden[0] || hidden > CARD.hidden[1] || leastHidden < CARD.hiddenHold))
      return undefined;

    // readable (CARD.read), at rest and at each instant of the hold: what hides each letter is the person (a line
    // behind) and the near layer's leaves (any line, which move ahead of every line), together
    const R = o.read ?? CARD.read;
    const instants: [Affine | undefined, Affine | undefined][] = [
      [behind[i] ? IDENTITY : undefined, o.near ? IDENTITY : undefined],
      ...(o.hold ?? []).map((h): [Affine | undefined, Affine | undefined] => [
        behind[i] ? h.back : undefined,
        o.near ? (behind[i] ? h.nearBack : h.near) : undefined,
      ]),
    ];
    const none = s.glyphs.map(() => 0);
    const both = (p: number[], n: number[]) => p.map((v, k) => 1 - (1 - v) * (1 - Math.min(1, R.near * n[k])));
    for (const [pa, na] of instants) {
      if (!pa && !na) continue;
      const cover = both(pa ? at(pa, coverOf) : none, na ? at(na, nearOf) : none);
      const quarter = (part: "tl" | "tr") => both(pa ? at(pa, coverOf, part) : none, na ? at(na, nearOf, part) : none);
      const tl = quarter("tl");
      const tr = quarter("tr");
      const top = tl.map((v, k) => Math.max(v, tr[k]));
      for (const w of wordsOf(s)) {
        if (cover[w[0]] > R.end || cover[w[w.length - 1]] > R.end) return undefined;
        if (hiddenOf(cover, w) > R.word) return undefined;
        // every letter under `letter`, but for one interior letter, which may go to `lost`; and every letter's top
        // quarters under `top` (occlude=bold's one letter aside), so what is hidden is mostly hidden from below
        const over = w.filter((k) => cover[k] > R.letter);
        if (over.length > 1) return undefined;
        const bold = o.bold && w.length >= 4;
        const most = bold ? R.bold : w.length >= R.long ? R.lostLong : R.lost;
        if (over.length && cover[over[0]] > most) return undefined;
        if (w.some((k) => top[k] > R.top && !(bold && k === over[0]))) return undefined;
      }
    }

    if (behind[i]) {
      score += 10 - 40 * Math.abs(hidden - CARD.hiddenAim) + 3 * (1 - y / H);
      // the most any letter is covered, at its worst over the hold: the less, the better the word reads
      if (!o.bold) score -= 12 * Math.max(0, Math.max(...inked.map((k) => worst[k])) - CARD.letterAim);
      // the head or the raised arms clip it from below, as TYSON's: its middle above the face's middle
      if (o.face && y - capH / 2 > o.face.y + o.face.h / 2) score -= 4;
      // staged: the person rising into its bottom half (the head, the shoulders) rather than across its top
      if (o.stage !== undefined && o.stage < 1) {
        const low = coverOf({ x: ink.x, y: y - capH / 2, w: ink.w, h: capH / 2 });
        const high = coverOf({ x: ink.x, y: y - capH, w: ink.w, h: capH / 2 });
        score += CARD.stageClip * Math.min(0.4, Math.max(0, low - high));
      }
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
      const [s0, s1] =
        o.stage !== undefined && o.stage < 1 && prev.line.behind !== behind[i] ? CARD.stageStagger : CARD.stagger;
      const st = s0 === CARD.stageStagger[0];
      score += dx >= s0 && dx <= s1 ? (st ? 3 : 2) : -2 * Math.max(0, dx - s1) * 10 - (st && dx < s0 ? 2 : 0);
    }
    return { line, hidden, letters, worst: Math.max(0, ...inked.map((k) => worst[k])), score };
  };

  // the caps were measured as shares of a landscape frame's height; a portrait frame's height is 1.8× its width, so
  // there they are shares of the short side (else no line fits the width at any size tried)
  const unit = Math.min(W, H);
  for (let cap = CARD.capMax; cap >= (o.capMin ?? CARD.capMin) - 1e-9; cap -= CARD.capStep) {
    const capH = cap * unit;
    // a line too wide at this size shrinks on its own (GORDON BELL under ADAM), down to `shrinkMin` of it
    const fitCap = (i: number) => {
      const [lo, hi] = inkSpanEm(shaped[i]);
      const wmax = (o.scale?.[i] ?? 1) > 1 ? CARD.widthBig : CARD.widthMax;
      return Math.min(capH * (o.scale?.[i] ?? 1), (wmax * W * shaped[i].capEm) / (hi - lo));
    };
    // staged: a line behind is `stage` of the biggest line in front, as it ends up (TYSON 0.75 of FURY)
    const fronts = shaped.map((_, i) => i).filter((i) => !behind[i]);
    const staged = o.stage !== undefined && o.stage < 1 && fronts.length > 0 && fronts.length < shaped.length;
    const frontCap = staged ? Math.max(...fronts.map(fitCap)) : 0;
    const capOf = (i: number) => (staged && behind[i] ? Math.min(fitCap(i), o.stage! * frontCap) : fitCap(i));
    if (shaped.some((_, i) => fitCap(i) < CARD.shrinkMin * capH * (o.scale?.[i] ?? 1))) continue;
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
