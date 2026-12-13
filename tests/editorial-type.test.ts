import { describe, it, expect } from "vitest";
import { VERB_REGISTRY } from "../src/verb-registry";
import type { AnchorRef, Token } from "../src/types/timeline";
import { timeTypeWords, typeFaces } from "../src/planner/type-block";
import { FRONT, layoutBlock, layoutFront, type ShapedLine } from "../src/compositor/type-layout";
import { layoutWord } from "../src/compositor/type-word";
import { markContrast, type TypeProps } from "../src/compositor/type";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;

/** A line of N capitals 0.6 em wide each, with a space between words (no ink). */
function shaped(text: string): ShapedLine {
  let x = 0;
  const glyphs = Array.from(text).map((ch, i) => {
    const g =
      ch === " " ? { id: 3, x } : { id: 40 + i, x, ink: [0, 0.714, 0.6, 0.714] as [number, number, number, number] };
    x += ch === " " ? 0.16 : 0.6;
    return g;
  });
  return { text, font: "f.ttf", capEm: 0.714, glyphs };
}

describe("type verb", () => {
  it("splits its lines on / and defaults behind to person", () => {
    const a = VERB_REGISTRY.type.toAction(anchor, { _target: "KID ADULTS / IS AN / EPIDEMIC" }) as unknown as Record<
      string,
      unknown
    >;
    expect(a.lines).toEqual(["KID ADULTS", "IS AN", "EPIDEMIC"]);
    expect(a.behind).toEqual(["person"]);
  });
  it("puts nothing behind above or below, and rejects an unknown place", () => {
    const a = VERB_REGISTRY.type.toAction(anchor, { _target: "A / B", place: "below" }) as unknown as Record<
      string,
      unknown
    >;
    expect(a.behind).toBeUndefined();
    expect(() => VERB_REGISTRY.type.toAction(anchor, { _target: "A", place: "left" })).toThrow(/place=/);
  });
});

describe("type style=front", () => {
  const front = (args: Record<string, string>) =>
    VERB_REGISTRY.type.toAction(anchor, args) as unknown as Record<string, unknown>;
  it("puts nothing behind, makes the middle line big, and reveals word by word", () => {
    const a = front({ _target: "THEY RAN IT / AGAIN / AND IT FAILED", style: "front" });
    expect(a.behind).toBeUndefined();
    expect(a.style).toBe("front");
    expect(a.hero).toEqual([1]);
    expect(a.by).toBe("word");
    expect(a.color).toBe("#FFFFFF");
    expect(front({ _target: "IT WORKED / GREAT", style: "front" }).hero).toEqual([1]);
  });
  it("takes the big lines from *stars*, and refuses the arguments it sets itself", () => {
    const a = front({ _target: "*MOMENT* / FOR ME / *NOW*", style: "front" });
    expect(a.lines).toEqual(["MOMENT", "FOR ME", "NOW"]);
    expect(a.hero).toEqual([0, 2]);
    expect(() => front({ _target: "A / B", style: "front", place: "auto" })).toThrow(/place=/);
  });
});

describe("type words", () => {
  const tok = (text: string, startMs: number): Token => ({ text, startMs, endMs: startMs + 200 });
  const tokens = [
    tok("so", 900),
    tok("kid", 1000),
    tok("adults", 1300),
    tok("is", 1700),
    tok("an", 1800),
    tok("epidemic", 2000),
  ];
  it("times each line on its first spoken word, ignoring case and punctuation", () => {
    const lines = timeTypeWords(["KID ADULTS", "IS AN", "EPIDEMIC!"], tokens, 1000, 2400);
    expect(lines.map((l) => l.startMs)).toEqual([1000, 1700, 2000]);
    expect(lines.every((l) => l.words.every((w) => w.matched))).toBe(true);
  });
  it("times a word the speaker didn't say just after the one before", () => {
    const [l] = timeTypeWords(["KID GLOVES"], tokens, 1000, 2400);
    expect(l.words[1].matched).toBe(false);
    expect(l.words[1].startMs).toBeGreaterThan(1000);
  });
});

describe("type faces", () => {
  const face = (x: number) => [{ x, y: 0.2, width: 0.2, height: 0.3 }];
  it("takes each step's face from the take on screen, never across a seam (keepMs)", () => {
    // two takes meet at 1000 ms; take A's last sample is nearer 1000 than take B's first
    const samples = [
      { timeMs: 800, faces: face(0.1), keepMs: [0, 1000] as [number, number] },
      { timeMs: 990, faces: face(0.1), keepMs: [0, 1000] as [number, number] },
      { timeMs: 1100, faces: face(0.6), keepMs: [1000, 2000] as [number, number] },
      { timeMs: 1300, faces: face(0.6), keepMs: [1000, 2000] as [number, number] },
    ];
    const got = typeFaces({ "host.mp4": samples }, 800, 1200)["host.mp4"];
    expect(got.map((f) => [f.tMs, f.x])).toEqual([
      [800, 0.1],
      [1000, 0.6],
      [1200, 0.6],
    ]);
  });
});

describe("type layout", () => {
  const W = 1080;
  const H = 1920;
  // the fixture's head: face box roughly x 330-690, y 750-1040
  const faces = [{ x: 330, y: 750, w: 360, h: 290 }];
  it("fits every line to the column and splits around the face", () => {
    const lay = layoutBlock(["KID ADULTS", "IS AN", "EPIDEMIC", "OF SORTS"].map(shaped), faces, W, H, "auto", true);
    // a block that may go behind gets the wider column (90%), so the head clips its lines rather than hiding them
    for (const l of lay.lines) expect(Math.round(l.inkR - l.inkL)).toBeLessThanOrEqual(972);
    const upper = lay.lines.filter((l) => l.group === "upper");
    const lower = lay.lines.filter((l) => l.group === "lower");
    expect(upper.length).toBeGreaterThan(0);
    expect(lower.length).toBeGreaterThan(0);
    // up by the head (a behind line may sit as low as the brow plus 12% of H), below the chin
    for (const l of upper) expect(l.baseline).toBeLessThan(750 + 0.12 * 290 + 0.12 * H + 1);
    for (const l of lower) expect(l.baseline - l.capH).toBeGreaterThan(1040);
    // the line just over the brow crosses the hair: behind; lines on the chest never are
    expect(upper[upper.length - 1].behind).toBe(true);
    expect(lower.some((l) => l.behind)).toBe(false);
    // Oren's framing (room above the face) keeps R13's profile
    expect(lay.chosen.tight).toBeUndefined();
  });
  it("in a tight framing, a behind line sits at the top, at most 30% hidden, its ends seen (TIGHT)", () => {
    // a selfie: landscape, the face about half the frame's height, its top a quarter of the way down
    const selfie = [{ x: 790, y: 260, w: 490, h: 500 }];
    const lay = layoutBlock(["KEY", "CONFLICTS"].map(shaped), selfie, 1920, 1080, "auto", true);
    expect(lay.chosen.tight).toBe(true);
    const [key, conflicts] = lay.lines;
    expect(conflicts.behind).toBe(false);
    expect(conflicts.baseline - conflicts.capH).toBeGreaterThanOrEqual(760 - 1);
    if (key.behind) {
      // as high as the frame allows: its top at the 2% margin
      expect(key.baseline - key.capH).toBeCloseTo(0.02 * 1080, 0);
      const r = lay.report[0];
      expect(r.hidden).toBeLessThanOrEqual(0.3);
      expect(r.letters.every((l) => !/\((1|3)\)/.test(l))).toBe(true);
    }
  });
  it("gap=head opens the behind line's word gap round the head", () => {
    const selfie = [{ x: 760, y: 260, w: 400, h: 450 }];
    const lay = layoutBlock(["IT WORKED"].map(shaped), selfie, 1920, 1080, "behind", true, { gap: "head" });
    const [line] = lay.lines;
    expect(line.behind).toBe(true);
    // the gap between IT and WORKED holds most of the head (the box stand-in, ±8%: x 728-1192)
    const itEnd = line.xs[1] + 0.6 * line.size;
    const workedStart = line.xs[3];
    expect(itEnd).toBeLessThan(728 + 0.5 * line.capH);
    expect(workedStart).toBeGreaterThan(1192 - 0.5 * line.capH);
    expect(lay.report[0].hidden).toBeLessThanOrEqual(0.27);
  });
  it("places a behind line so the person hides part of it but no word mostly (OCCLUSION)", () => {
    // a narrower head than the fixture's: one that covers 43% of a full-column line can't be in the band
    const narrow = [{ x: 360, y: 750, w: 300, h: 290 }];
    const lay = layoutBlock(["MIGRATION", "SYSTEM"].map(shaped), narrow, W, H, "auto", true);
    const behind = lay.report.filter((r) => r.behind);
    expect(behind.length).toBeGreaterThan(0);
    for (const r of behind) {
      // R13: 5-15% hidden, never past 27% a word, the head clipping only the bottom of the letters
      expect(r.hidden).toBeGreaterThanOrEqual(0.05);
      expect(r.hidden).toBeLessThanOrEqual(0.15);
      for (const w of r.words) expect(w.hidden).toBeLessThanOrEqual(0.27);
      expect(r.depth).toBeLessThanOrEqual(0.45);
    }
    // occlude=less aims lower
    const less = layoutBlock(["MIGRATION", "SYSTEM"].map(shaped), narrow, W, H, "auto", true, { occlude: "less" });
    for (const r of less.report.filter((x) => x.behind)) expect(r.hidden).toBeLessThanOrEqual(0.08);
  });
  it("keeps everything in front without a matte, and below with place=below", () => {
    const front = layoutBlock(["IS AN", "EPIDEMIC"].map(shaped), faces, W, H, "auto", false);
    expect(front.lines.some((l) => l.behind)).toBe(false);
    const below = layoutBlock(["IS AN", "EPIDEMIC"].map(shaped), faces, W, H, "below", true);
    expect(below.lines.every((l) => l.group === "lower")).toBe(true);
  });
});

describe("type layout, style=front", () => {
  const W = 1920;
  const H = 1080;
  it("stacks small, BIG, small up from the bottom band, centred, all in front, no wider than the frame allows", () => {
    const lay = layoutFront(["I WORKED ON THIS", "DATA MIGRATION", "SYSTEM"].map(shaped), [1], [], W, H);
    const [a, b, c] = lay.lines;
    expect(c.baseline).toBeCloseTo(FRONT.bottom * H);
    expect(a.baseline).toBeLessThan(b.baseline - b.capH);
    expect(b.baseline).toBeLessThan(c.baseline - c.capH);
    expect(b.capH / a.capH).toBeGreaterThan(1.5);
    expect(a.capH).toBeCloseTo(c.capH);
    for (const l of lay.lines) {
      expect(l.behind).toBe(false);
      expect(l.inkR - l.inkL).toBeLessThanOrEqual(FRONT.maxW * W + 0.5);
      expect((l.inkL + l.inkR) / 2).toBeCloseTo(W / 2);
    }
  });
  it("leans toward the face and shrinks rather than cover the mouth", () => {
    // a big face low in frame: the face box's lower part reaches into the band
    const faces = [{ x: 1000, y: 380, w: 420, h: 420 }];
    const lay = layoutFront(["THEY RAN IT", "AGAIN", "AND IT FAILED"].map(shaped), [1], faces, W, H);
    expect(lay.chosen.scale).toBeLessThan(1);
    expect(lay.chosen.scale).toBeGreaterThanOrEqual(FRONT.minScale);
    const top = lay.lines[0].baseline - lay.lines[0].capH;
    // clear of the mouth, unless it would have had to shrink past minScale
    expect(lay.chosen.scale === FRONT.minScale || top >= 380 + FRONT.clearFaceFh * 420 - 1).toBe(true);
    const mid = (lay.lines[1].inkL + lay.lines[1].inkR) / 2;
    expect(mid).toBeGreaterThan(W / 2);
  });
});

describe("type tight framing, the word look", () => {
  /** capitals 0.68 em apart, 0.62 em of ink each: a heavy sans's proportions */
  const heavy = (text: string): ShapedLine => {
    let x = 0;
    const glyphs = Array.from(text).map((ch, i) => {
      const g =
        ch === " " ? { id: 3, x } : { id: 40 + i, x, ink: [0, 0.7, 0.62, 0.7] as [number, number, number, number] };
      x += ch === " " ? 0.26 : 0.68;
      return g;
    });
    return { text, font: "f.ttf", capEm: 0.7, glyphs };
  };
  const face = { x: 830, y: 300, w: 260, h: 300 };
  it("puts one word across the face, the head taking one interior letter, the rest small in front", () => {
    const L = layoutWord(["DATA", "MIGRATION", "SYSTEM"].map(heavy), [], [face], 1920, 1080, "w.ttf")!;
    expect(L.font).toBe("w.ttf");
    expect(L.chosen.look).toBe("G");
    expect(L.chosen.pass).toBe(true);
    const k = L.chosen.key!;
    const r = L.report[k];
    expect(r.behind).toBe(true);
    expect(r.hidden).toBeGreaterThanOrEqual(0.06);
    expect(r.hidden).toBeLessThanOrEqual(0.25);
    expect(r.letters.length).toBeLessThanOrEqual(1);
    for (const l of r.letters) {
      const at = Number(/\((\d+)\)/.exec(l)![1]);
      expect(at).toBeGreaterThan(1);
      expect(at).toBeLessThan(r.text.length);
    }
    for (const [i, line] of L.lines.entries()) if (i !== k) expect(line.behind).toBe(false);
    for (const [i, line] of L.lines.entries()) if (i !== k) expect(line.capH).toBeLessThan(L.lines[k].capH / 2);
  });
  it("takes the starred line as the key word", () => {
    const L = layoutWord(["DATA", "MIGRATION", "SYSTEM"].map(heavy), [2], [face], 1920, 1080, "w.ttf")!;
    expect([2, undefined]).toContain(L.chosen.look === "front" ? undefined : L.chosen.key);
  });
  it("never hides a short word: a three-letter word keeps every letter, a two-word line opens its gap instead", () => {
    const L = layoutWord(["KEY"].map(heavy), [], [face], 1920, 1080, "w.ttf")!;
    if (L.chosen.look === "G") {
      expect(L.report[0].hidden).toBeLessThanOrEqual(0.12);
      expect(L.report[0].letters).toEqual([]);
    }
    process.env.STUDIO_TYPE_WORD = "look=E";
    try {
      const E = layoutWord(["IT RAN"].map(heavy), [], [face], 1920, 1080, "w.ttf")!;
      expect(E.chosen.look).toBe("E");
      expect(E.report[0].hidden).toBeLessThanOrEqual(0.02);
      expect(E.chosen.gapRatio).toBeGreaterThanOrEqual(1);
      // the gap holds the head box
      const L0 = E.lines[0];
      const gapL = L0.xs[1] + 0.62 * L0.size;
      const gapR = L0.xs[3];
      expect(gapL).toBeLessThanOrEqual(face.x);
      expect(gapR).toBeGreaterThanOrEqual(face.x + face.w);
    } finally {
      delete process.env.STUDIO_TYPE_WORD;
    }
  });
  it("is asked for with stars and look=lines", () => {
    const a = VERB_REGISTRY.type.toAction(anchor, { _target: "RAN IT / *AGAIN*", look: "lines" }) as unknown as Record<
      string,
      unknown
    >;
    expect(a.lines).toEqual(["RAN IT", "AGAIN"]);
    expect(a.hero).toEqual([1]);
    expect(a.look).toBe("lines");
  });
});

describe("type automatic contrast", () => {
  const line: ShapedLine = shaped("SKY");
  const grid = (v: number) => ({
    w: 192,
    h: 108,
    cell: 10,
    tMs: [0],
    frames: [Buffer.alloc(192 * 108, v).toString("base64")],
  });
  const lay = () => layoutFront([line], [0], [], 1920, 1080);
  const props = (v: number, extra: Partial<TypeProps> = {}) =>
    ({ lines: [], lumaGrid: grid(v), ...extra }) as unknown as TypeProps;
  it("marks a line over a bright background, and not over a dark one", () => {
    const bright = lay();
    markContrast(bright, [line], props(190));
    expect(bright.lines[0].contrast).toBe("s1");
    const dark = lay();
    markContrast(dark, [line], props(40));
    expect(dark.lines[0].contrast).toBeUndefined();
  });
  it("scales the treatment: a small line gets the outline, a big one over a very bright sky the stronger shadow", () => {
    const small = layoutFront([line], [], [], 1920, 1080);
    expect(small.lines[0].capH).toBeLessThan(0.08 * 1080);
    markContrast(small, [line], props(190));
    expect(small.lines[0].contrast).toBe("s2");
    const big = lay();
    markContrast(big, [line], props(240));
    expect(big.lines[0].contrast).toBe("s1strong");
    const asked = lay();
    markContrast(asked, [line], props(240, { contrast: "s3" }));
    expect(asked.lines[0].contrast).toBe("s3");
  });
  it("leaves a block with its own shadow, or contrast=off, alone", () => {
    const a = lay();
    markContrast(a, [line], props(230, { shadow: "#000" }));
    expect(a.lines[0].contrast).toBeUndefined();
    const b = lay();
    markContrast(b, [line], props(230, { contrast: "off" }));
    expect(b.lines[0].contrast).toBeUndefined();
  });
});

describe("type tight framing, speech order", () => {
  const heavy = (text: string): ShapedLine => {
    let x = 0;
    const glyphs = Array.from(text).map((ch, i) => {
      const g =
        ch === " " ? { id: 3, x } : { id: 40 + i, x, ink: [0, 0.7, 0.62, 0.7] as [number, number, number, number] };
      x += ch === " " ? 0.26 : 0.68;
      return g;
    });
    return { text, font: "f.ttf", capEm: 0.7, glyphs };
  };
  const face = { x: 830, y: 330, w: 260, h: 300 };
  it("puts the front lines said before the key word above it and the ones after below, top to bottom", () => {
    const L = layoutWord(["DEV", "STAGING", "PRODUCTION"].map(heavy), [1], [face], 1920, 1080, "w.ttf")!;
    expect(L.chosen.look).toBe("G");
    expect(L.chosen.key).toBe(1);
    const top = (i: number) => L.lines[i].baseline - L.lines[i].capH;
    expect(L.lines[0].baseline).toBeLessThanOrEqual(top(1));
    expect(L.lines[1].baseline).toBeLessThanOrEqual(top(2));
    expect(L.lines[0].behind).toBe(false);
    expect(L.lines[2].behind).toBe(false);
    // the small lines keep a title-safe margin
    expect(L.lines[0].baseline - L.lines[0].capH).toBeGreaterThanOrEqual(0.05 * 1080 - 0.5);
    expect(L.lines[2].baseline).toBeLessThanOrEqual(0.95 * 1080);
  });
  it("keeps the key word's place in speech order when it comes first or last", () => {
    for (const lines of [
      ["MIGRATION", "DATA SYSTEM"],
      ["DATA SYSTEM", "MIGRATION"],
    ]) {
      const L = layoutWord(lines.map(heavy), [lines.indexOf("MIGRATION")], [face], 1920, 1080, "w.ttf")!;
      if (L.chosen.look === "front") continue;
      expect(L.lines[0].baseline).toBeLessThan(L.lines[1].baseline);
    }
  });
});

describe("type starred lines", () => {
  const act = (args: Record<string, string>) =>
    VERB_REGISTRY.type.toAction(anchor, args) as unknown as Record<string, unknown>;
  it("keeps a long starred line's strongest word starred, the words round it lines of their own", () => {
    const a = act({ _target: "LAST YEAR I BUILT / *AN AI RUNNING COACH*" });
    expect(a.lines).toEqual(["LAST YEAR I BUILT", "AN AI RUNNING", "COACH"]);
    expect(a.hero).toEqual([2]);
    const b = act({ _target: "*MIGRATION IS THE KEY*" });
    expect(b.lines).toEqual(["MIGRATION", "IS THE KEY"]);
    expect(b.hero).toEqual([0]);
    expect(act({ _target: "*BEAT MALCOLM*" }).lines).toEqual(["BEAT MALCOLM"]);
  });
  it("takes look=condensed for the condensed word look", () => {
    expect(act({ _target: "FREE APP", look: "condensed" }).look).toBe("condensed");
  });
});
