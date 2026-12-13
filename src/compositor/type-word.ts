// Editorial type in tight framing, the word look (docs/editorial-type.md § Tight framing): R14's close-framing
// references G and H (reelkalakaar's TE[X]T and CAP[C]UT, ~/para/projects/studio-next/research/r14-close-framing-reference.md),
// the two Adam picked as the most readable. One word, huge, in a heavy geometric sans, across the face at eye or
// forehead level, the head taking one interior letter and nothing a reader needs. The block's other lines go small,
// in front, at the bottom. When no word can sit like that, a two-word line opens its word gap round the head (R14's
// E, "behind ___ a person": nothing hidden); when neither fits, the whole block goes in front.
//
// The lines here are shaped in TYPE_FONTS.word (props.shapedWord, ./type-shape.ts), not the block's own font.
import type { BlockLayout, Coverage, FaceBox, LineReport, PlacedLine, ShapedLine } from "./type-layout";
import { areaTables, faceMatte, frozenHead, inkSpan, layoutFront, wordsOf } from "./type-layout";
import type { Rect } from "./types";

export const WORD = {
  /** the word's cap height at most this of H (G and H: 36%), and its ink at most this of W */
  capMaxH: 0.36,
  maxW: 0.92,
  /** smaller, when the word won't sit right at full size */
  scales: [1, 0.92, 0.85, 0.78, 0.7, 0.62],
  /** the share of the word's ink the head hides: aimed for, and the most (G 17%, H 13%) */
  band: [0.1, 0.2] as [number, number],
  hiddenMax: 0.25,
  /** less than this and the word is not across the head: not the look */
  hiddenMin: 0.06,
  /** a letter more than this hidden is the one the head takes: at most one, inside a word of `minWordLen`+ letters,
   *  never a word's first or last; every other letter at most `edgeMax` (the head's edges clip its neighbours) */
  takenAt: 0.5,
  edgeMax: 0.35,
  minWordLen: 4,
  /** the line's first and last letters show (at most this hidden), and a short word (under 4 letters) all of it */
  endsMax: 0.05,
  shortWordMax: 0.12,
  /** a word's only vowel is never the letter taken (C_T could be any of five words); a second vowel left in sight
   *  (D_TA, GR_AT) keeps the word's shape, and it is spoken as it shows */
  /** the word's centre, in face heights below the face top: tried range, and where G and H sit (+0.36-0.38 Vision fh;
   *  our detector's box is smaller, so a little more of it) */
  centreFh: [-0.4, 0.55] as [number, number],
  centreAimFh: 0.35,
  stepFh: 0.05,
  stepW: 0.005,
  /** the frame's margins, of W and H (the big word); the small lines in front keep a title-safe margin, `safeTop`
   *  from the top (style=front's layout keeps 5% of the sides and its last baseline at 90%) */
  sideMargin: 0.02,
  topMargin: 0.02,
  safeTop: 0.05,
  /** a candidate line: one word, or a short phrase (at most 2 words, this many letters) */
  phraseMax: 9,
  /** E: a two-word line (each word at most `gapWordMax` letters), cap heights tried (of H; R14: 18-26%), the gap
   *  this many times the person's width at the line's height (R14: 1.0-1.15) and never less than the head's
   *  extent over the block, centre from the eyes to the chin */
  gapWordMax: 8,
  gapCaps: [0.26, 0.23, 0.2, 0.17, 0.14],
  gapK: [1.0, 1.15] as [number, number],
  gapCentreFh: [0.2, 1.0] as [number, number],
  gapAimFh: 0.45,
  /** E's ink hidden, at most */
  gapHiddenMax: 0.02,
  /** the small lines in front stay this far under the word, of H */
  clearH: 0.02,
};

/** the profile, with `STUDIO_TYPE_WORD="key=value,…"` number keys replaced, and `look=G|E` forcing a look (for a
 *  feedback sheet: the best of that look even past the rules) */
function wordProfile(): { W: typeof WORD; force?: "G" | "E" } {
  const t: Record<string, unknown> = { ...WORD };
  let force: "G" | "E" | undefined;
  for (const kv of (process.env.STUDIO_TYPE_WORD ?? "").split(",").filter(Boolean)) {
    const [k, v] = kv.split("=");
    if (k === "look" && (v === "G" || v === "E")) force = v;
    else if (typeof t[k] === "number" && Number.isFinite(Number(v))) t[k] = Number(v);
    else throw new Error(`STUDIO_TYPE_WORD: ${kv} is not look=G|E or a number key of WORD`);
  }
  return { W: t as typeof WORD, force };
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const VOWELS = new Set(Array.from("AEIOU"));

interface Candidate {
  look: "G" | "E";
  line: number;
  size: number;
  origin: number;
  baseline: number;
  gapAt?: number;
  gapPx?: number;
  gapRatio?: number;
  hidden: number;
  glyph: Map<number, number>;
  words: number[];
  depth: number;
  pass: boolean;
  cost: number;
  why: string;
}

/**
 * The word look for a tight-framed block, or undefined when the block has no line to try (then the caller lays it
 * out as before). `hero`: the starred lines (the key word); none, every line short enough is tried and the one that
 * sits best wins.
 */
export function layoutWord(
  shaped: ShapedLine[],
  hero: number[],
  faces: FaceBox[],
  W: number,
  H: number,
  font: string,
  matte?: Coverage,
): BlockLayout | undefined {
  const { W: P, force } = wordProfile();
  if (!faces.length || !shaped.length) return undefined;
  const head = frozenHead(faces);
  const cover = matte ?? faceMatte(faces, W, H);
  const tables = areaTables(cover);
  const words = shaped.map(wordsOf);
  const spans = shaped.map(inkSpan);
  const chars = shaped.map((l) => Array.from(l.text.replace(/\s+/g, "")));

  /** each frame's mean coverage of a rect */
  const covIn = (r: Rect): number[] => {
    const c = cover.cell;
    const x0 = Math.max(0, Math.min(cover.w, r.x / c));
    const x1 = Math.max(0, Math.min(cover.w, (r.x + r.w) / c));
    const y0 = Math.max(0, Math.min(cover.h, r.y / c));
    const y1 = Math.max(0, Math.min(cover.h, (r.y + r.h) / c));
    if (x1 <= x0 || y1 <= y0 || r.w * r.h <= 0) return tables.map(() => 0);
    const X0 = Math.floor(x0);
    const X1 = Math.ceil(x1);
    const Y0 = Math.floor(y0);
    const Y1 = Math.ceil(y1);
    const inside = ((x1 - x0) * (y1 - y0) * c * c) / (r.w * r.h);
    return tables.map((t) => {
      const s =
        t[Y1 * (cover.w + 1) + X1] -
        t[Y0 * (cover.w + 1) + X1] -
        t[Y1 * (cover.w + 1) + X0] +
        t[Y0 * (cover.w + 1) + X0];
      return (s / ((X1 - X0) * (Y1 - Y0))) * inside;
    });
  };
  const rectOf = (i: number, g: number, size: number, origin: number, baseline: number, gapAt?: number, gapPx = 0) => {
    const gl = shaped[i].glyphs[g];
    const [l, t, w, h] = gl.ink!;
    const shift = gapAt !== undefined && g >= gapAt ? gapPx : 0;
    return { x: origin + (gl.x + l) * size + shift, y: baseline - t * size, w: w * size, h: h * size };
  };
  /** a line at a placement, worst frame: the whole ink, each glyph, each word, the deepest covered column */
  const measure = (i: number, size: number, origin: number, baseline: number, gapAt?: number, gapPx?: number) => {
    const all = words[i].flatMap((w) => w.glyphs);
    const rects = new Map(all.map((g) => [g, rectOf(i, g, size, origin, baseline, gapAt, gapPx)]));
    const per = new Map(all.map((g) => [g, covIn(rects.get(g)!)]));
    const area = (gs: number[]) => gs.reduce((s, g) => s + rects.get(g)!.w * rects.get(g)!.h, 0);
    const worst = (gs: number[]) => {
      const a = area(gs);
      return Math.max(
        ...tables.map((_, f) => gs.reduce((s, g) => s + per.get(g)![f] * rects.get(g)!.w * rects.get(g)!.h, 0) / a),
      );
    };
    const glyph = new Map(all.map((g) => [g, Math.max(...per.get(g)!)]));
    return { hidden: worst(all), glyph, words: words[i].map((w) => worst(w.glyphs)) };
  };

  /**
   * The small lines in front, in speech order round the key line: the lines before it stacked down from the top
   * margin, the lines after it stacked up from the bottom band (style=front's layout for both). The word goes between,
   * so the block reads top to bottom in the order it is said.
   */
  const frontAround = (key: number) => {
    const before = shaped.flatMap((_, i) => (i < key ? [i] : []));
    const after = shaped.flatMap((_, i) => (i > key ? [i] : []));
    const lines = new Map<number, PlacedLine>();
    let top = P.topMargin * H;
    let bottom = H;
    if (before.length) {
      const f = layoutFront(
        before.map((i) => shaped[i]),
        [],
        faces,
        W,
        H,
      );
      const dy = P.safeTop * H - (f.lines[0].baseline - f.lines[0].capH);
      before.forEach((i, j) => {
        const L = f.lines[j];
        lines.set(i, { ...L, baseline: L.baseline + dy });
      });
      top = Math.max(...before.map((i) => lines.get(i)!.baseline)) + P.clearH * H;
    }
    if (after.length) {
      const f = layoutFront(
        after.map((i) => shaped[i]),
        [],
        faces,
        W,
        H,
      );
      after.forEach((i, j) => lines.set(i, f.lines[j]));
      bottom = Math.min(...f.lines.map((L) => L.baseline - L.capH)) - P.clearH * H;
    }
    return { lines, top, bottom };
  };

  /** G: the rules for one word through the face; the cost (lower wins) and why it fails */
  const judgeG = (i: number, m: ReturnType<typeof measure>): { pass: boolean; cost: number; why: string } => {
    const all = words[i].flatMap((w) => w.glyphs);
    const fails: string[] = [];
    if (m.hidden > P.hiddenMax) fails.push(`hidden ${Math.round(m.hidden * 100)}%`);
    if (m.hidden < P.hiddenMin) fails.push("not across the head");
    if (m.glyph.get(all[0])! > P.endsMax || m.glyph.get(all[all.length - 1])! > P.endsMax) fails.push("an end");
    const taken = all.filter((g) => m.glyph.get(g)! > P.takenAt);
    if (taken.length > 1) fails.push(`${taken.length} letters`);
    const edges = all.filter((g) => !taken.includes(g) && m.glyph.get(g)! > P.edgeMax);
    if (edges.length) fails.push("a neighbour");
    let mid = 0;
    for (const g of taken) {
      const w = words[i].findIndex((x) => x.glyphs.includes(g));
      const wg = words[i][w].glyphs;
      const k = wg.indexOf(g);
      const letter = chars[i][all.indexOf(g)];
      if (wg.length < P.minWordLen) fails.push("a short word");
      if (k === 0 || k === wg.length - 1) fails.push("a word's end");
      const word = wg.map((x) => chars[i][all.indexOf(x)]);
      if (VOWELS.has(letter) && word.filter((ch) => VOWELS.has(ch)).length < 2) fails.push(`the only vowel ${letter}`);
      mid += Math.abs(k - (wg.length - 1) / 2) / wg.length;
    }
    words[i].forEach((w, k) => {
      if (w.glyphs.length < P.minWordLen && m.words[k] > P.shortWordMax) fails.push(`${w.text} hidden`);
    });
    const [lo, hi] = P.band;
    const cost = 8 * Math.max(0, lo - m.hidden, m.hidden - hi) + mid;
    return { pass: !fails.length, cost: cost + (fails.length ? 100 + 10 * fails.length : 0), why: fails.join(", ") };
  };

  const candidates: Candidate[] = [];
  const eligible = (i: number) =>
    hero.length ? hero.includes(i) : words[i].length === 1 || (words[i].length === 2 && chars[i].length <= P.phraseMax);
  for (let i = 0; i < shaped.length; i++) {
    const [lo, hi] = spans[i];
    const around = frontAround(i);
    // G
    if (eligible(i)) {
      const full = Math.min((P.maxW * W) / (hi - lo), (P.capMaxH * H) / shaped[i].capEm);
      for (const k of P.scales) {
        const size = full * k;
        const capH = shaped[i].capEm * size;
        const inkW = (hi - lo) * size;
        let best: Candidate | undefined;
        for (let c = P.centreFh[0]; c <= P.centreFh[1] + 1e-9; c += P.stepFh) {
          const baseline = head.fy + c * head.fh + capH / 2;
          if (baseline - capH < around.top || baseline > around.bottom) continue;
          for (let x0 = P.sideMargin * W; x0 + inkW <= (1 - P.sideMargin) * W + 1e-6; x0 += P.stepW * W) {
            const origin = x0 - lo * size;
            const m = measure(i, size, origin, baseline);
            const j = judgeG(i, m);
            const cost =
              j.cost + 1.5 * (1 - k) + 0.4 * Math.abs(c - P.centreAimFh) + (0.3 * Math.abs(x0 + inkW / 2 - W / 2)) / W;
            if (!best || cost < best.cost)
              best = { look: "G", line: i, size, origin, baseline, ...m, depth: 0, pass: j.pass, cost, why: j.why };
          }
        }
        if (best) candidates.push(best);
      }
    }
    // E
    if (words[i].length === 2 && words[i].every((w) => w.glyphs.length <= P.gapWordMax)) {
      const gapAt = words[i][1].glyphs[0];
      const w1 = inkRightEm(shaped[i], words[i][0].glyphs) - lo;
      const w2 = hi - inkLeftEm(shaped[i], words[i][1].glyphs);
      const natural = inkLeftEm(shaped[i], words[i][1].glyphs) - inkRightEm(shaped[i], words[i][0].glyphs);
      for (const capFrac of P.gapCaps) {
        const size = (capFrac * H) / shaped[i].capEm;
        const capH = capFrac * H;
        for (let c = P.gapCentreFh[0]; c <= P.gapCentreFh[1] + 1e-9; c += P.stepFh) {
          const baseline = head.fy + c * head.fh + capH / 2;
          if (baseline - capH < around.top || baseline > around.bottom) continue;
          const ext = personIn(cover, baseline - capH, baseline, head.cx);
          if (!ext) continue;
          const gapW = Math.max(ext.union[1] - ext.union[0], P.gapK[0] * ext.width);
          const mid = (ext.union[0] + ext.union[1]) / 2;
          const left = mid - gapW / 2 - w1 * size;
          const right = mid + gapW / 2 + w2 * size;
          if (left < P.sideMargin * W || right > (1 - P.sideMargin) * W) continue;
          const origin = left - lo * size;
          const gapPx = gapW - natural * size;
          const m = measure(i, size, origin, baseline, gapAt, gapPx);
          const ratio = gapW / ext.width;
          const fails: string[] = [];
          if (m.hidden > P.gapHiddenMax) fails.push(`hidden ${Math.round(m.hidden * 100)}%`);
          const cost =
            (fails.length ? 100 : 0) +
            10 * (P.gapCaps[0] - capFrac) +
            0.4 * Math.abs(c - P.gapAimFh) +
            2 * Math.max(0, ratio - P.gapK[1]);
          candidates.push({
            look: "E",
            line: i,
            size,
            origin,
            baseline,
            gapAt,
            gapPx,
            gapRatio: ratio,
            ...m,
            depth: 0,
            pass: !fails.length,
            cost,
            why: fails.join(", "),
          });
        }
      }
    }
  }
  if (process.env.STUDIO_TYPE_DEBUG === "2")
    for (const c of [...candidates].sort((a, b) => a.cost - b.cost).slice(0, 8))
      console.error(
        `  word ${c.look} ${shaped[c.line].text} cap ${Math.round(shaped[c.line].capEm * c.size)} hidden ${Math.round(c.hidden * 100)}% cost ${c.cost.toFixed(2)} ${c.why}`,
      );

  const pick = (look: "G" | "E", passing: boolean) =>
    candidates.filter((c) => c.look === look && (!passing || c.pass)).sort((a, b) => a.cost - b.cost)[0];
  const best = force ? pick(force, false) : (pick("G", true) ?? pick("E", true));

  const lines: PlacedLine[] = Array.from({ length: shaped.length });
  const report: LineReport[] = shaped.map((l) => ({
    text: l.text,
    behind: false,
    hidden: 0,
    words: wordsOf(l).map((w) => ({ text: w.text, hidden: 0 })),
    depth: 0,
    letters: [],
    hero: false,
  }));
  if (!best) {
    // neither look fits: the block in front, the key line big (style=front's layout)
    const keys = hero.length ? hero : [longest(shaped)];
    const f = layoutFront(shaped, keys, faces, W, H);
    return { ...f, font, chosen: { ...f.chosen, look: "front", tight: true } };
  }
  const i = best.line;
  for (const [k, L] of frontAround(i).lines) lines[k] = L;
  const xs = shaped[i].glyphs.map(
    (gl, g) => best.origin + gl.x * best.size + (best.gapAt !== undefined && g >= best.gapAt ? best.gapPx! : 0),
  );
  const [lo, hi] = spans[i];
  lines[i] = {
    size: best.size,
    xs,
    baseline: best.baseline,
    capH: shaped[i].capEm * best.size,
    inkL: best.origin + lo * best.size,
    inkR: best.origin + hi * best.size + (best.gapPx ?? 0),
    group: "upper",
    behind: true,
  };
  const all = words[i].flatMap((w) => w.glyphs);
  report[i] = {
    text: shaped[i].text,
    behind: true,
    hidden: r2(best.hidden),
    words: words[i].map((w, k) => ({ text: w.text, hidden: r2(best.words[k]) })),
    depth: 0,
    letters: all.flatMap((g, k) => ((best.glyph.get(g) ?? 0) > P.takenAt ? [`${chars[i][k] ?? "?"}(${k + 1})`] : [])),
    hero: true,
  };
  return {
    lines,
    report,
    font,
    chosen: {
      split: 1,
      base: Math.round(best.baseline),
      aboveFace: r2((head.fy - best.baseline) / head.fh),
      dx: Math.round((lines[i].inkL + lines[i].inkR) / 2 - W / 2),
      scale: r2(lines[i].capH / H),
      score: r2(best.cost),
      tight: true,
      look: best.look,
      key: i,
      pass: best.pass,
      ...(best.gapPx !== undefined ? { gapPx: Math.round(best.gapPx), gapRatio: r2(best.gapRatio!) } : {}),
    },
    column: { x: lines[i].inkL, w: lines[i].inkR - lines[i].inkL },
    head: { brow: head.brow, chin: head.chin, union: head.union },
  };
}

function longest(shaped: ShapedLine[]): number {
  return shaped.reduce(
    (b, l, i) => (l.text.replace(/\s/g, "").length > shaped[b].text.replace(/\s/g, "").length ? i : b),
    0,
  );
}
function inkLeftEm(l: ShapedLine, gs: number[]): number {
  return Math.min(...gs.map((g) => l.glyphs[g].x + l.glyphs[g].ink![0]));
}
function inkRightEm(l: ShapedLine, gs: number[]): number {
  return Math.max(...gs.map((g) => l.glyphs[g].x + l.glyphs[g].ink![0] + l.glyphs[g].ink![2]));
}

/**
 * The person across a band of rows [y0, y1] (frame px): in each frame, the run of columns more than a third covered
 * that holds (or is nearest) x `near`. The union over the frames, and the median run's width.
 */
function personIn(c: Coverage, y0: number, y1: number, near: number) {
  const Y0 = Math.max(0, Math.floor(y0 / c.cell));
  const Y1 = Math.min(c.h, Math.ceil(y1 / c.cell));
  if (Y1 <= Y0) return undefined;
  const runs: [number, number][] = [];
  for (const f of c.frames) {
    const on = Array.from({ length: c.w }, (_, x) => {
      let k = 0;
      for (let y = Y0; y < Y1; y++) if (f[y * c.w + x] > 127) k++;
      return k / (Y1 - Y0) > 1 / 3;
    });
    const nx = Math.max(0, Math.min(c.w - 1, Math.floor(near / c.cell)));
    let at = -1;
    for (let d = 0; d < c.w && at < 0; d++) {
      if (nx - d >= 0 && on[nx - d]) at = nx - d;
      else if (nx + d < c.w && on[nx + d]) at = nx + d;
    }
    if (at < 0) continue;
    let a = at;
    let b = at;
    while (a > 0 && on[a - 1]) a--;
    while (b < c.w - 1 && on[b + 1]) b++;
    runs.push([a * c.cell, (b + 1) * c.cell]);
  }
  if (!runs.length) return undefined;
  const widths = runs.map(([a, b]) => b - a).sort((p, q) => p - q);
  return {
    union: [Math.min(...runs.map((r) => r[0])), Math.max(...runs.map((r) => r[1]))] as [number, number],
    width: widths[Math.floor(widths.length / 2)],
  };
}
