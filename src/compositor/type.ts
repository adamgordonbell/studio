// Editorial type, at a frame (docs/editorial-type.md): the block's layout (./type-layout.ts, once per block) and
// each line's entrance at this frame, as text ops for the renderer (renderer/src/type.rs). A line enters on its
// first spoken word (or each word on its own, `by=word`):
//
//   wipe     left to right behind a soft edge half a cap height wide, clearing a slight blur (0.3 s)
//   blur     letters arrive left to right, each fading in out of a Gaussian blur (the fixture's "wipe", 0.29 s)
//   stretch  the line arrives stretched 1.9x tall and smeared vertically, and settles (0.21 s)
//   pop      the line is there, at once (two frames up from nothing); style=front: scaling down from 125% too
//   focus    the unit sharpens out of a blur, settling from 108% (0.23 s)
//   reveal   style=front's small words: each rises a little out of a slight blur (0.15 s)
//
// Without in=, the block's keyword line (its biggest) pops and the rest wipe (R13's measures of Oren's blocks), each
// unit 0.05 s after its word starts. style=front (foreground kinetic type): each word on its own word, a frame early
// (R13: DOAC lands within a frame), small words reveal, big ones pop (in= sets the big lines' entrance).
//
// Lines hold to the block's end, then the block fades out over 0.15 s.
import type { BlockLayout, FaceBox, PlacedLine, Place, ShapedLine } from "./type-layout";
import { layoutBlock, layoutFront, tightFraming } from "./type-layout";
import { layoutWord } from "./type-word";
import type { MatteGrid } from "./type-matte";
import type { DrawOp, Rect, Sources, TextOp } from "./types";
import type { LayerEntry } from "../types/composition";
import type { TypeLinePlan, TypeFaceSample } from "../planner/type-block";

export type Entrance = "wipe" | "blur" | "stretch" | "pop" | "focus" | "reveal";

/** A type entry's props, as the planner (src/planner/type-block.ts) and ./type-shape.ts leave them. */
export interface TypeProps {
  lines: TypeLinePlan[];
  /** front: foreground kinetic type (./type-layout.ts layoutFront) */
  style?: "front";
  /** style=front: the big lines; otherwise the starred key line (tight framing's word look puts it behind) */
  hero?: number[];
  /** tight framing: "lines" keeps the block's own layout (no word look); "condensed" sets the word look in a
   *  condensed heavy sans with a dark outline (R14's F, Dee Nimmin's FREE APP) */
  look?: "lines" | "condensed";
  /** per line, from `studio-render --shape` (stamped before the draw list is written) */
  shaped?: ShapedLine[];
  /** the same lines in TYPE_FONTS.word, for tight framing's word look (./type-word.ts) */
  shapedWord?: ShapedLine[];
  faces?: Record<string, TypeFaceSample[]>;
  place?: Place;
  in?: Entrance;
  by?: "line" | "word";
  font?: "serif" | "sans";
  color?: string;
  stroke?: string;
  shadow?: string;
  behind?: string[];
  occlude?: "more" | "less";
  gap?: "head";
  /** a bright background's treatment (CONTRAST): a style, or off */
  contrast?: ContrastStyle | "off";
  nudge?: ([number, number] | undefined)[];
  /** the person's matte under the block (./type-matte.ts, stamped before the draw list is written) */
  matteGrid?: MatteGrid;
  /** the picture's luma on the same grid and frames, for CONTRAST */
  lumaGrid?: MatteGrid;
}

export const TYPE_FONTS: Record<string, { file: string; trackingEm: number; wordSpaceEm: number }> = {
  serif: { file: "NotoSerifDisplay-ExtraCondensedBlack.ttf", trackingEm: -0.04, wordSpaceEm: 0.24 },
  sans: { file: "Montserrat-Black.ttf", trackingEm: -0.05, wordSpaceEm: 0.2 },
  /** style=front: a geometric sans, Bold for the small lines, Black for the big ones, at their own spacing */
  frontSmall: { file: "Montserrat-Bold.ttf", trackingEm: 0, wordSpaceEm: 0.26 },
  frontHero: { file: "Montserrat-Black.ttf", trackingEm: -0.01, wordSpaceEm: 0.24 },
  /** tight framing's word look (R14's G and H): a heavy geometric sans at an open, even spacing */
  word: { file: "Montserrat-Black.ttf", trackingEm: 0.01, wordSpaceEm: 0.26 },
  /** look=condensed (R14's F): Anton, a condensed heavy sans (SIL OFL, OFL-Anton.txt) */
  condensed: { file: "Anton-Regular.ttf", trackingEm: 0.01, wordSpaceEm: 0.22 },
};

/** The word look's font for a block. */
export const wordFont = (p: TypeProps): (typeof TYPE_FONTS)[string] =>
  p.look === "condensed" ? TYPE_FONTS.condensed : TYPE_FONTS.word;
/** look=condensed's outline, em of the line */
const CONDENSED_STROKE = { color: "#111111", widthEm: 0.06 };

/** Whether a block gets its lines shaped in TYPE_FONTS.word too (it may land in tight framing). */
export const wantsWordLook = (p: TypeProps): boolean =>
  p.style !== "front" && p.look !== "lines" && !!p.behind?.includes("person") && !p.gap;

/** The font of line `i` of a block. */
export function typeLineFont(p: TypeProps, i: number): (typeof TYPE_FONTS)[string] {
  if (p.style === "front") return p.hero?.includes(i) ? TYPE_FONTS.frontHero : TYPE_FONTS.frontSmall;
  return TYPE_FONTS[p.font ?? "serif"] ?? TYPE_FONTS.serif;
}
export const TYPE_COLOR = "#FAF8F2";

const E = {
  wipe: { s: 0.3, softCaps: 0.5, blurCaps: 0.03 },
  blur: { s: 0.2917, glyphFadeS: 0.125, blurCaps: 0.05 },
  stretch: { s: 0.2083, from: 1.9, smearCaps: 0.6, fadeIn: 0.4 },
  exitS: 0.15,
  pop: { s: 0.067 },
  /** style=front: the pop also scales down from this, over `frontPopS` */
  frontPop: { from: 1.25, s: 0.167 },
  focus: { s: 0.233, blurCaps: 0.22, from: 1.08 },
  reveal: { s: 0.15, riseCaps: 0.18, blurCaps: 0.06 },
  /** style=front: a unit enters this long after its word starts (R13: DOAC's median is 0.04 s early) */
  frontOnsetS: -0.033,
  /** a unit enters this long after its word starts (R13: word start + 0.05 s) */
  onsetS: 0.05,
  /** a word's own wipe, by=word: shorter, as a word is a fraction of the line */
  wordWipeS: 0.2,
};

/** the outline's width and the shadow's softness and drop, in em of the line */
const STROKE_EM = 0.035;
const SHADOW = { sigmaEm: 0.05, dyEm: 0.025 };

/**
 * Automatic contrast: white type over a bright background (a sky) loses its edges. A line whose visible ink sits
 * on more than `brightShare` of bright cells (luma over `light`, the picture under it, the person's cells left out
 * for a behind line, the median over the sampled frames) gets a soft dark halo, unless the block sets its own
 * shadow= or stroke=. Dark backgrounds get nothing.
 */
export const CONTRAST = {
  light: 175,
  brightShare: 0.3,
  /** the automatic treatment by size and brightness: a line under `smallCapH` of the frame's height gets the
   *  outline (a soft shadow does nothing at that size); a big one over a background brighter than `veryBright`
   *  (mean luma 0-1 under its visible ink) gets the default's stronger, tighter shadow */
  smallCapH: 0.08,
  smallStyle: "s2" as ContrastStyle,
  veryBright: 0.8,
  /** the style a bright background gets unless the block says contrast= (Adam to pick; STUDIO_TYPE_CONTRAST
   *  overrides it for a sheet) */
  default: "s1" as ContrastStyle,
  styles: {
    /** a soft drop shadow, down and right, half black */
    s1: { shadow: { color: "rgba(0,0,0,0.5)", sigmaEm: 0.035, dxEm: 0.025, dyEm: 0.035 } },
    /** a thin near-black navy outline: 0.035 em stroked under the fill shows 0.0175 em, 2.5% of a 0.7 em cap */
    s2: { stroke: { color: "#0B1220", widthEm: 0.035 } },
    /** a dark navy glow all round */
    s3: { shadow: { color: "rgba(11,31,58,0.95)", sigmaEm: 0.06, dxEm: 0, dyEm: 0.01 } },
    /** a warm off-white with a faint shadow */
    s4: { color: "#F2E4C4", shadow: { color: "rgba(0,0,0,0.35)", sigmaEm: 0.05, dxEm: 0.01, dyEm: 0.02 } },
    /** S1 over a very bright background: darker and tighter */
    s1strong: { shadow: { color: "rgba(0,0,0,0.62)", sigmaEm: 0.022, dxEm: 0.02, dyEm: 0.028 } },
  } as Record<
    ContrastStyle | "s1strong",
    {
      color?: string;
      stroke?: { color: string; widthEm: number };
      shadow?: { color: string; sigmaEm: number; dxEm: number; dyEm: number };
    }
  >,
};
export type ContrastStyle = "s1" | "s2" | "s3" | "s4";

/** The contrast style a block asks for (its contrast=, else STUDIO_TYPE_CONTRAST), "auto" for none, or undefined
 *  for off. */
function contrastStyle(p: TypeProps): ContrastStyle | "auto" | undefined {
  const want = p.contrast ?? process.env.STUDIO_TYPE_CONTRAST?.toLowerCase();
  if (want === undefined) return "auto";
  return want in CONTRAST.styles && want !== "s1strong" ? (want as ContrastStyle) : undefined;
}

/** Mark each line of a layout whose background is bright (CONTRAST), from the block's luma and matte grids. */
export function markContrast(lay: BlockLayout, shaped: ShapedLine[], p: TypeProps): void {
  const lg = p.lumaGrid;
  if (!lg?.frames.length || p.shadow || p.stroke || p.look === "condensed" || !contrastStyle(p)) return;
  const lumas = lg.frames.map((f) => new Uint8Array(Buffer.from(f, "base64")));
  const mg = p.matteGrid;
  const mattes = mg?.w === lg.w ? mg.frames.map((f) => new Uint8Array(Buffer.from(f, "base64"))) : [];
  lay.lines.forEach((L, i) => {
    const s = shaped[i];
    if (!L || !s) return;
    const H = lg.h * lg.cell;
    const stats = lumas.map((lum, f) => {
      let bright = 0;
      let seen = 0;
      let sum = 0;
      s.glyphs.forEach((g, k) => {
        if (!g.ink) return;
        const [l, t, w, h] = g.ink;
        const x0 = Math.max(0, Math.floor((L.xs[k] + l * L.size) / lg.cell));
        const x1 = Math.min(lg.w, Math.ceil((L.xs[k] + (l + w) * L.size) / lg.cell));
        const y0 = Math.max(0, Math.floor((L.baseline - t * L.size) / lg.cell));
        const y1 = Math.min(lg.h, Math.ceil((L.baseline - (t - h) * L.size) / lg.cell));
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++) {
            const c = y * lg.w + x;
            if (L.behind && mattes[f] && mattes[f][c] > 127) continue;
            seen++;
            sum += lum[c];
            if (lum[c] > CONTRAST.light) bright++;
          }
      });
      return seen ? { share: bright / seen, mean: sum / seen / 255 } : { share: 0, mean: 0 };
    });
    const mid = [...stats].sort((a, b) => a.share - b.share)[Math.floor(stats.length / 2)];
    // STUDIO_TYPE_CONTRAST_SHARE replaces the threshold for a sheet (-1: every line)
    const share = Number(process.env.STUDIO_TYPE_CONTRAST_SHARE ?? CONTRAST.brightShare);
    if (mid.share <= share) return;
    const asked = contrastStyle(p);
    L.contrast =
      asked && asked !== "auto"
        ? asked
        : L.capH < CONTRAST.smallCapH * H
          ? CONTRAST.smallStyle
          : mid.mean > CONTRAST.veryBright
            ? "s1strong"
            : CONTRAST.default;
  });
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (p: number) => p * p * (3 - 2 * p);
const easeOut = (p: number) => 1 - (1 - p) ** 3;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The block's layout, once per entry (it is frozen over the block). */
const layouts = new WeakMap<LayerEntry, BlockLayout>();

export interface TypeContext {
  width: number;
  height: number;
  fps: number;
  sources: Sources;
  /** the pictures on screen at frame n (the camera, a PiP), for where the face is */
  picturesAt: (n: number) => DrawOp[];
}

/** The face boxes over the block in frame px: each sample of the recording the biggest picture shows, mapped through
 *  that picture's crop and box at the sample's time (or, given `atFrame`, at that frame: the head where it is in the
 *  scene as that frame frames it, for a layout pinned to the scene, ./collage.ts). */
export function blockFaces(p: TypeProps, startMs: number, endMs: number, c: TypeContext, atFrame?: number): FaceBox[] {
  const out: FaceBox[] = [];
  const lists = Object.entries(p.faces ?? {});
  if (!lists.length) return out;
  const samples = lists.flatMap(([src, ss]) => ss.map((s) => ({ src, s })));
  const inside = samples.filter(({ s }) => s.tMs >= startMs - 200 && s.tMs <= endMs);
  const use = inside.length ? inside : samples;
  const step = Math.max(1, Math.floor(use.length / 12));
  for (let i = 0; i < use.length; i += step) {
    const { src, s } = use[i];
    const n = atFrame ?? Math.round((Math.min(Math.max(s.tMs, startMs), endMs - 1) / 1000) * c.fps);
    const pics = c
      .picturesAt(n)
      .filter((o) => !o.still && o.dst.w > 0 && o.dst.h > 0)
      .sort((a, b) => b.dst.w * b.dst.h - a.dst.w * a.dst.h);
    // the picture of this face's recording, else (a proxy under another name) the biggest one, when it is the only list
    const pic = pics.find((o) => o.src === src) ?? (lists.length === 1 ? pics[0] : undefined);
    const info = pic && c.sources[pic.src];
    if (!pic || !info) continue;
    const kx = pic.dst.w / pic.crop.w;
    const ky = pic.dst.h / pic.crop.h;
    const box: Rect = {
      x: pic.dst.x + (s.x * info.width - pic.crop.x) * kx,
      y: pic.dst.y + (s.y * info.height - pic.crop.y) * ky,
      w: s.w * info.width * kx,
      h: s.h * info.height * ky,
    };
    // a face outside its picture's box (cropped away by a PiP) is not where the head is on screen
    const cx = box.x + box.w / 2;
    if (cx < pic.dst.x || cx > pic.dst.x + pic.dst.w) continue;
    out.push(box);
  }
  return out;
}

export function typeLayout(entry: LayerEntry, c: TypeContext): BlockLayout | undefined {
  const known = layouts.get(entry);
  if (known) return known;
  const p = entry.props as unknown as TypeProps;
  if (p.shaped?.length !== p.lines.length) return undefined;
  const faces = blockFaces(p, entry.startMs, entry.endMs, c);
  const g = p.matteGrid;
  const matte = g
    ? { w: g.w, h: g.h, cell: g.cell, frames: g.frames.map((f) => new Uint8Array(Buffer.from(f, "base64"))) }
    : undefined;
  const place = p.place ?? "auto";
  const behindOk = !!p.behind?.includes("person");
  const word =
    p.style !== "front" &&
    wantsWordLook(p) &&
    p.shapedWord?.length === p.lines.length &&
    tightFraming(faces, c.width, c.height, place, behindOk).tight
      ? layoutWord(p.shapedWord, p.hero ?? [], faces, c.width, c.height, wordFont(p).file, matte)
      : undefined;
  const lay =
    word ??
    (p.style === "front"
      ? layoutFront(p.shaped, p.hero ?? [], faces, c.width, c.height, p.nudge)
      : layoutBlock(p.shaped, faces, c.width, c.height, place, behindOk, {
          matte,
          occlude: p.occlude,
          gap: p.gap,
          nudge: p.nudge,
        }));
  markContrast(lay, lay.font && p.shapedWord ? p.shapedWord : p.shaped, p);
  layouts.set(entry, lay);
  if (process.env.STUDIO_TYPE_DEBUG)
    console.error(
      `type ${(entry.startMs / 1000).toFixed(2)}s: ${matte ? `matte ${matte.frames.length} frames` : `${faces.length} faces`}, ` +
        `chosen ${JSON.stringify(lay.chosen)}` +
        lay.report
          .map(
            (r, i) =>
              `\n  ${r.text}: ${lay.lines[i].group}${r.behind ? ` behind ${pct(r.hidden)}` : ""} cap ${lay.lines[i].capH.toFixed(0)}${lay.lines[i].contrast ? ` contrast ${lay.lines[i].contrast}` : ""}` +
              (r.behind
                ? ` [${r.words.map((w) => `${w.text} ${pct(w.hidden)}`).join(", ")}] depth ${pct(r.depth)} letters ${r.letters.join(" ") || "none"}${r.hero ? " hero" : ""}`
                : ""),
          )
          .join(""),
    );
  return lay;
}

/** The glyph indexes of each word of a shaped line (spaces have no ink and split words). */
function wordGlyphs(s: ShapedLine): number[][] {
  const words: number[][] = [[]];
  s.glyphs.forEach((g, i) => {
    if (!g.ink && words[words.length - 1].length) words.push([]);
    else if (g.ink) words[words.length - 1].push(i);
  });
  return words.filter((w) => w.length);
}

/** The text ops of a type entry at composition time `tMs`. */
export function typeOps(
  entry: LayerEntry,
  where: { z: number; layer: string; entry: number },
  tMs: number,
  c: TypeContext,
): TextOp[] {
  const p = entry.props as unknown as TypeProps;
  const lay = typeLayout(entry, c);
  if (!lay || !p.shaped) return [];
  // the word look's lines are shaped in its own font
  const shapedLines = lay.font && p.shapedWord ? p.shapedWord : p.shaped;
  const front = p.style === "front";
  const color = p.color ?? TYPE_COLOR;
  const exit = clamp01((entry.endMs - tMs) / 1000 / E.exitS);
  const behindOps: TextOp[] = [];
  const frontOps: TextOp[] = [];

  const biggest = lay.lines.reduce((b, L, i) => (L.capH > lay.lines[b].capH ? i : b), 0);
  p.lines.forEach((plan, li) => {
    const L = lay.lines[li];
    const s = shapedLines[li];
    if (!L || !s) return;
    const entrance: Entrance = front
      ? p.hero?.includes(li)
        ? (p.in ?? "pop")
        : "reveal"
      : (p.in ?? (li === biggest && lay.lines.length > 1 ? "pop" : "wipe"));
    const onset = front ? E.frontOnsetS : E.onsetS;
    const font = lay.font ?? typeLineFont(p, li).file;
    const words = wordGlyphs(s);
    // the units that enter on their own: the line, or each word on its spoken time
    const units =
      p.by === "word" && words.length === plan.words.length
        ? words.map((g, i) => ({ glyphs: g, startMs: plan.words[i].startMs, word: true }))
        : [{ glyphs: words.flat(), startMs: plan.startMs, word: false }];
    const out = L.behind ? behindOps : frontOps;
    for (const u of units)
      out.push(...unitOps(u, L, (tMs - u.startMs) / 1000 - onset, entrance, exit).map((o) => ({ ...o, font })));
  });

  const base = { kind: "text" as const, ...where, component: "type", color };
  const stamp = (o: TextOp, behind: boolean): TextOp => ({
    ...base,
    ...o,
    // explicit on every op: the entry's behind= is for its behind lines only (docs/layers.md)
    behind: behind && p.behind?.length ? p.behind : [],
  });
  // behind lines first, so one occluder follows them and the lines in front land on top of the person
  return [...behindOps.map((o) => stamp(o, true)), ...frontOps.map((o) => stamp(o, false))];

  function unitOps(
    u: { glyphs: number[]; word: boolean },
    L: PlacedLine,
    t: number,
    entrance: Entrance,
    exitK: number,
  ): TextOp[] {
    if (t < 0 || !u.glyphs.length || exitK <= 0) return [];
    // the unit's middle, for a scale about it
    const ux0 = Math.min(...u.glyphs.map((i) => L.xs[i]));
    const ux1 = Math.max(...u.glyphs.map((i) => L.xs[i] + (inkRight(L, i) ?? 0)));
    const ucx = (ux0 + ux1) / 2;
    const ucy = L.baseline - L.capH / 2;
    /** a run of the unit's glyphs, `k` times its size about the unit's middle and `dy` px down */
    const run = (gs: number[], extra: Partial<TextOp>, k = 1, dy = 0): TextOp => {
      const size = L.size * k;
      return {
        size: r2(size),
        glyphs: gs.map((i) => shapedOf(L)!.glyphs[i].id),
        xs: gs.map((i) => r2(ucx + (L.xs[i] - ucx) * k)),
        y: r2(ucy + (L.baseline - ucy) * k + dy),
        opacity: r2(exitK),
        ...(p.stroke ? { stroke: { color: p.stroke, width: r2(STROKE_EM * size) } } : {}),
        ...(p.shadow
          ? { shadow: { color: p.shadow, sigma: r2(SHADOW.sigmaEm * size), dy: r2(SHADOW.dyEm * size) } }
          : {}),
        ...(L.contrast ? contrastFor(size, L.contrast) : {}),
        ...(p.look === "condensed" && lay!.font && L.behind
          ? { stroke: { color: CONDENSED_STROKE.color, width: r2(CONDENSED_STROKE.widthEm * size) } }
          : {}),
        ...extra,
      } as TextOp;
    };
    const exitBlur = (1 - exitK) * 0.04 * L.capH;
    const settled = (): TextOp[] => [run(u.glyphs, exitBlur > 0.3 ? { blur: [r2(exitBlur), r2(exitBlur)] } : {})];

    if (entrance === "wipe") {
      const dur = u.word ? E.wordWipeS : E.wipe.s;
      const pr = clamp01(t / dur);
      if (pr >= 1) return settled();
      const e = smooth(pr);
      const soft = E.wipe.softCaps * L.capH;
      const x0w = Math.min(...u.glyphs.map((i) => L.xs[i]));
      const x1w = Math.max(...u.glyphs.map((i) => L.xs[i] + (inkRight(L, i) ?? 0)));
      const edge = x0w + (x1w - x0w + soft) * e;
      const sigma = (1 - e) * E.wipe.blurCaps * L.capH;
      return [
        run(u.glyphs, {
          wipe: [r2(edge - soft), r2(edge)],
          ...(sigma > 0.3 ? { blur: [r2(sigma), r2(sigma)] } : {}),
        }),
      ];
    }
    if (entrance === "pop") {
      const pr = clamp01(t / E.pop.s);
      if (!front) return pr >= 1 ? settled() : [{ ...run(u.glyphs, {}), opacity: r2(pr * exitK) }];
      const ps = clamp01(t / E.frontPop.s);
      if (ps >= 1) return settled();
      const k = 1 + (E.frontPop.from - 1) * (1 - easeOut(ps));
      return [{ ...run(u.glyphs, {}, k), opacity: r2(pr * exitK) }];
    }
    if (entrance === "focus") {
      const pr = clamp01(t / E.focus.s);
      if (pr >= 1) return settled();
      const e = easeOut(pr);
      const sigma = (1 - e) * E.focus.blurCaps * L.capH;
      const k = 1 + (E.focus.from - 1) * (1 - e);
      return [
        {
          ...run(u.glyphs, sigma > 0.3 ? { blur: [r2(sigma), r2(sigma)] } : {}, k),
          opacity: r2(clamp01(pr * 2) * exitK),
        },
      ];
    }
    if (entrance === "reveal") {
      const pr = clamp01(t / E.reveal.s);
      if (pr >= 1) return settled();
      const e = easeOut(pr);
      const sigma = (1 - e) * E.reveal.blurCaps * L.capH;
      return [
        {
          ...run(
            u.glyphs,
            sigma > 0.3 ? { blur: [r2(sigma), r2(sigma)] } : {},
            1,
            (1 - e) * E.reveal.riseCaps * L.capH,
          ),
          opacity: r2(smooth(pr) * exitK),
        },
      ];
    }
    if (entrance === "blur") {
      const n = u.glyphs.length;
      const stepS = (E.blur.s - E.blur.glyphFadeS) / Math.max(n - 1, 1);
      if (t >= E.blur.s) return settled();
      const ops: TextOp[] = [];
      u.glyphs.forEach((g, k) => {
        const pr = clamp01((t - k * stepS) / E.blur.glyphFadeS);
        if (pr <= 0) return;
        const sigma = (1 - pr) * E.blur.blurCaps * L.capH;
        ops.push({
          ...run([g], sigma > 0.3 ? { blur: [r2(sigma), r2(sigma)] } : {}),
          opacity: r2(smooth(pr) * exitK),
        });
      });
      return ops;
    }
    // stretch
    const pr = clamp01(t / E.stretch.s);
    if (pr >= 1) return settled();
    const q = easeOut(pr);
    const sy = 1 + (E.stretch.from - 1) * (1 - q);
    const len = (1 - q) * E.stretch.smearCaps * L.capH;
    // a vertical box smear of length L has the standard deviation L / sqrt(12)
    return [
      {
        ...run(u.glyphs, {
          stretch: [r2(sy), r2(L.baseline - L.capH / 2)],
          ...(len > 1 ? { blur: [0, r2(len / Math.sqrt(12))] } : {}),
        }),
        opacity: r2(clamp01(pr / E.stretch.fadeIn) * exitK),
      },
    ];
  }

  function contrastFor(size: number, st: string): Partial<TextOp> {
    const c = CONTRAST.styles[st as ContrastStyle];
    if (!c) return {};
    return {
      ...(c.color ? { color: c.color } : {}),
      ...(c.stroke ? { stroke: { color: c.stroke.color, width: r2(c.stroke.widthEm * size) } } : {}),
      ...(c.shadow
        ? {
            shadow: {
              color: c.shadow.color,
              sigma: r2(c.shadow.sigmaEm * size),
              dy: r2(c.shadow.dyEm * size),
              ...(c.shadow.dxEm ? { dx: r2(c.shadow.dxEm * size) } : {}),
            },
          }
        : {}),
    };
  }
  function shapedOf(L: PlacedLine): ShapedLine | undefined {
    return shapedLines[lay!.lines.indexOf(L)];
  }
  function inkRight(L: PlacedLine, i: number): number | undefined {
    const g = shapedOf(L)?.glyphs[i];
    return g?.ink ? (g.ink[0] + g.ink[2]) * L.size : undefined;
  }
}
