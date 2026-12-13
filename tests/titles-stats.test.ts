// Stat counters, title cards and lower thirds (docs/titles-stats.md): the verbs, the count, the schedule of a
// terminal's typing, and that nothing is drawn over the face.
import { describe, it, expect } from "vitest";
import { applyVerbAlias, VERB_REGISTRY } from "../src/verb-registry";
import { parseStatNumber } from "../src/verbs-titles";
import type { AnchorRef, Token } from "../src/types/timeline";
import type { LayerEntry } from "../src/types/composition";
import type { DrawOp, Op, TextOp } from "../src/compositor/types";
import type { ShapedLine } from "../src/compositor/type-layout";
import {
  chapterParts,
  statText,
  statValue,
  terminalSchedule,
  titleOps,
  titleRuns,
  type TitleContext,
} from "../src/compositor/titles";
import { headOf, roomBeside } from "../src/compositor/titles-layout";
import { titleFamilyProps } from "../src/planner/titles-block";
import { SUPPORTED } from "../src/compositor/evaluate";

const anchor = 1 as AnchorRef;
const act = (verb: string, args: Record<string, string>) =>
  VERB_REGISTRY[verb].toAction(anchor, args) as unknown as Record<string, unknown>;

/** A run of N glyphs 0.6 em apart (a tabular face: every figure the same width), with ink on all but spaces. */
function shaped(text: string, font = "f.ttf"): ShapedLine {
  const glyphs = Array.from(text).map((ch, i) =>
    ch === " "
      ? { id: 3, x: i * 0.6 }
      : { id: 100 + ch.charCodeAt(0), x: i * 0.6, ink: [0.04, 0.7, 0.52, 0.7] as [number, number, number, number] },
  );
  return { text, font, capEm: 0.7, glyphs };
}

/** An entry with every run it draws shaped as above (what titles-shape.ts stamps from the renderer). */
function entry(component: string, props: Record<string, unknown>, startMs = 0, endMs = 3000): LayerEntry {
  const e = { component, startMs, endMs, props: { ...props } } as unknown as LayerEntry;
  (e.props as Record<string, unknown>).shapes = Object.fromEntries(
    titleRuns(e).map((r) => [r.key, shaped(r.text, r.font)]),
  );
  return e;
}

const W = 1920;
const H = 1080;
/** A full-frame camera; with `face`, its one face box (0..1 of the recording) for the whole block. */
function ctx(fw = W, fh = H): TitleContext {
  const pic = {
    src: "host.mp4",
    dst: { x: 0, y: 0, w: fw, h: fh },
    crop: { x: 0, y: 0, w: fw, h: fh },
  } as unknown as DrawOp;
  return {
    width: fw,
    height: fh,
    fps: 30,
    sources: { "host.mp4": { width: fw, height: fh, fps: 30 } },
    accent: "#A78BFA",
    picturesAt: () => [pic],
  };
}
const FACE = { x: 0.42, y: 0.22, w: 0.17, h: 0.32 };
const faces = { "host.mp4": [0, 1000, 2000, 3000].map((tMs) => ({ tMs, ...FACE })) };
const faceRect = { x0: FACE.x * W, x1: (FACE.x + FACE.w) * W, y0: FACE.y * H, y1: (FACE.y + FACE.h) * H };

const where = { z: 10, layer: "stat+tag", entry: 0 };
const ops = (e: LayerEntry, tMs: number): Op[] => titleOps(e, where, tMs, ctx());

/** The box an op covers: a fill's dst, a text run's ink (0.6 em a glyph, cap-high). */
function box(o: Op): { x0: number; x1: number; y0: number; y1: number } {
  if (o.kind === "fill") {
    const d = o.dst;
    return { x0: d.x, x1: d.x + d.w, y0: d.y, y1: d.y + d.h };
  }
  const t = o as TextOp;
  return { x0: Math.min(...t.xs), x1: Math.max(...t.xs) + 0.6 * t.size, y0: t.y - 0.7 * t.size, y1: t.y };
}
const hits = (a: ReturnType<typeof box>, b: typeof faceRect) =>
  a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

describe("stat verb", () => {
  it("reads the number, its decimals, separators, prefix and suffix", () => {
    expect(parseStatNumber("3.2x")).toEqual({ prefix: "", suffix: "x", to: 3.2, decimals: 1, commas: false });
    expect(parseStatNumber("$1.2M")).toEqual({ prefix: "$", suffix: "M", to: 1.2, decimals: 1, commas: false });
    expect(parseStatNumber("12,400")).toMatchObject({ to: 12400, commas: true, decimals: 0 });
    expect(parseStatNumber("99.9%")).toMatchObject({ to: 99.9, suffix: "%", decimals: 1 });
    expect(parseStatNumber("~40 ms")).toMatchObject({ prefix: "~", to: 40, suffix: " ms" });
    expect(parseStatNumber("250K")).toMatchObject({ to: 250, suffix: "K" });
    expect(() => parseStatNumber("lots")).toThrow(/needs a number/);
    expect(() => parseStatNumber("3 of 5")).toThrow(/one number/);
  });
  it("takes label=, from=, count= and side=, and refuses what it does not know", () => {
    const a = act("stat", { _target: "3.2x", label: "faster deploys", from: "1", count: "0.8", side: "left" });
    expect(a).toMatchObject({ verb: "stat", from: 1, label: "faster deploys", count: 0.8, side: "left" });
    expect(act("stat", { _target: "3.2x", side: "auto" }).side).toBeUndefined();
    expect(() => act("stat", { _target: "3.2x", place: "left" })).toThrow(/place=/);
    expect(() => act("stat", { _target: "3.2x", count: "soon" })).toThrow(/count=/);
  });
});

describe("the count", () => {
  const p = { number: parseStatNumber("$1,250.5K"), from: 0 };
  it("formats every value as written", () => {
    expect(statText(p.number, 0)).toBe("$0.0K");
    expect(statText(p.number, 1250.5)).toBe("$1,250.5K");
    expect(statText(parseStatNumber("3.2x"), 1.04)).toBe("1.0x");
    expect(statText(parseStatNumber("12%"), 5.5)).toBe("6%");
  });
  it("starts at from=, rises without going back, and lands exactly", () => {
    const vs = Array.from({ length: 100 }, (_, i) => statValue(p, i * 0.03, 3));
    expect(vs[0]).toBe(0);
    for (let i = 1; i < vs.length; i++) expect(vs[i]).toBeGreaterThanOrEqual(vs[i - 1]);
    expect(statValue(p, 2.5, 3)).toBe(1250.5);
    // eased out: past halfway in the first third of the count
    expect(statValue(p, 0.1 + 0.4, 3)).toBeGreaterThan(625);
  });
  it("shapes every string it shows, with tabular figures", () => {
    const e = entry("stat", { number: parseStatNumber("100%"), from: 0, label: "of races" });
    const keys = new Set(titleRuns(e).map((r) => r.key));
    for (let f = 0; f < 90; f++) {
      const s = statText(parseStatNumber("100%"), statValue({ number: parseStatNumber("100%"), from: 0 }, f / 30, 3));
      expect([...keys].some((k) => k.endsWith(`|tnum|${s}`))).toBe(true);
    }
  });
  it("keeps the suffix still while the digits count (right-aligned in the final number's box)", () => {
    const e = entry("stat", { number: parseStatNumber("100%"), from: 0 });
    const pct = new Set<number>();
    const widths = new Set<number>();
    let seen = 0;
    for (let f = 4; f < 80; f += 3) {
      // outside the landing pop (block seconds 1.3 to 1.54), which scales the number about its middle
      if (f / 30 >= 1.25 && f / 30 <= 1.6) continue;
      const num = ops(e, (f / 30) * 1000).find((o) => o.kind === "text");
      if (!num) continue;
      seen++;
      widths.add(num.glyphs.length);
      // the % is the last glyph: its pen x never moves
      pct.add(Math.round(num.xs[num.xs.length - 1]));
    }
    expect(seen).toBeGreaterThan(10);
    expect(widths.size).toBeGreaterThan(1); // "0%" … "100%": the digit count changed under it
    expect(pct.size).toBe(1);
  });
});

describe("title style=", () => {
  it("is the title verb with style=, and the text pill without", () => {
    expect(applyVerbAlias("title", { _target: "X", style: "chapter" })?.verb).toBe("title-style");
    expect(applyVerbAlias("title", { _target: "X" })).toBeNull();
  });
  it("splits lines on a spaced slash only, so paths keep theirs", () => {
    const a = act("title-style", {
      _target: "$ kubectl apply -f k8s/coach.yaml / agent.kagent.dev/coach created",
      style: "terminal",
    });
    expect(a.lines).toEqual(["$ kubectl apply -f k8s/coach.yaml", "agent.kagent.dev/coach created"]);
  });
  it("refuses an unknown style and arguments for another style", () => {
    expect(() => act("title-style", { _target: "X", style: "fancy" })).toThrow(/style=/);
    expect(() => act("title-style", { _target: "X", style: "stamp", panel: "off" })).toThrow(/panel=/);
    expect(() => act("title-style", { _target: "X", style: "terminal", bg: "card" })).toThrow(/bg=/);
  });
  it("splits a chapter into a kicker and a title", () => {
    expect(chapterParts(["Chapter 2: The Migration"])).toEqual({ kicker: "CHAPTER 2", title: "THE MIGRATION" });
    expect(chapterParts(["Part one", "Origins"])).toEqual({ kicker: "PART ONE", title: "ORIGINS" });
    expect(chapterParts(["The Migration"])).toEqual({ title: "THE MIGRATION" });
  });
  it("types a command letter by letter, then shows its output whole", () => {
    const lines = ["$ kubectl get pods", "coach-7f9 Running"];
    const s = terminalSchedule(
      lines,
      lines.map((l) => shaped(l)),
    );
    expect(s[0].kind).toBe("cmd");
    expect(s[1].kind).toBe("out");
    for (let i = 3; i < s[0].at.length; i++) expect(s[0].at[i]).toBeGreaterThan(s[0].at[i - 1]);
    // about 30 letters a second
    const rate = (s[0].at.length - 2) / (s[0].end - s[0].at[2]);
    expect(rate).toBeGreaterThan(20);
    expect(rate).toBeLessThan(45);
    expect(new Set(s[1].at).size).toBe(1);
    expect(s[1].start).toBeGreaterThan(s[0].end);
  });
  it("draws a chapter card over the whole frame and the letters come in left to right", () => {
    const e = entry("title-style", { style: "chapter", lines: ["Chapter 1: The Rivalry"] });
    const early = ops(e, 450).filter((o) => o.kind === "text");
    const late = ops(e, 2000).filter((o) => o.kind === "text");
    const card = ops(e, 2000).find((o) => o.kind === "fill")!;
    expect(card.dst).toMatchObject({ x: 0, y: 0, w: W, h: H });
    const glyphs = (os: TextOp[]) => os.reduce((n, o) => n + o.glyphs.length, 0);
    expect(glyphs(early)).toBeLessThan(glyphs(late));
  });
});

describe("tag verb", () => {
  it("makes chips from lines, a lower third from name=/role= or style=name", () => {
    expect(act("tag", { _target: "KubeCon NA 2026 / Core contributor" })).toMatchObject({
      style: "chip",
      lines: ["KubeCon NA 2026", "Core contributor"],
    });
    expect(act("tag", { name: "Adam Gordon Bell", role: "Developer Advocate" })).toMatchObject({
      style: "name",
      lines: ["Adam Gordon Bell", "Developer Advocate"],
    });
    expect(act("tag", { _target: "Adam / Advocate", style: "name" }).style).toBe("name");
    expect(() => act("tag", { _target: "A / B / C", style: "name" })).toThrow(/name and a role/);
  });
  it("is what lower-third with role= becomes; lower-third with title= is still the name card", () => {
    expect(applyVerbAlias("lower-third", { name: "A", role: "B" })?.verb).toBe("tag");
    expect(applyVerbAlias("lower-third", { name: "A", title: "B" })?.verb).toBe("name-card");
  });
  it("brings a chip in on its spoken word", () => {
    const tokens = [
      { text: "at", startMs: 1000, endMs: 1100 },
      { text: "KubeCon", startMs: 1200, endMs: 1600 },
      { text: "talking", startMs: 2400, endMs: 2700 },
    ] as Token[];
    const p = titleFamilyProps(
      "tag",
      { style: "chip", lines: ["KubeCon NA 2026", "Talk: agents"] },
      tokens,
      {},
      900,
      4000,
    );
    expect(p.lineStartMs).toEqual([1200, 2400]);
  });

  it("refuses a chip whose word is spoken after its block ends, naming the chip and the word", () => {
    // the cookbook's KubeCon chips under "I'm Adam…, I work for Pulumi,": both words come after the phrase
    const tokens = [
      { text: "Pulumi,", startMs: 1000, endMs: 1400 },
      { text: "KubeCon", startMs: 1900, endMs: 2300 },
      { text: "talking", startMs: 2900, endMs: 3200 },
    ] as Token[];
    const props = (endMs: number) =>
      titleFamilyProps("tag", { style: "chip", lines: ["KubeCon NA 2026", "Talk: agents"] }, tokens, {}, 0, endMs);
    expect(() => props(2000)).toThrow(/tag chip "KubeCon NA 2026": its word "KubeCon" is spoken at 1\.90s/);
    expect(() => props(3000)).toThrow(/tag chip "Talk: agents": its word "Talk:" is spoken at 2\.90s/);
    expect(props(4000).lineStartMs).toEqual([1900, 2900]);
    // a word not spoken near the block at all (here past the look-ahead) still shows the chip with the block
    expect(props(300).lineStartMs).toEqual([null, null]);
  });
});

describe("beside the person, never over the face", () => {
  it("picks the side with more room", () => {
    const head = headOf([{ x: 1100, y: 200, w: 300, h: 350 }])!;
    expect(roomBeside(head, W).side).toBe("left");
    expect(roomBeside(head, W, "right").side).toBe("right");
    expect(roomBeside(undefined, W).side).toBe("right");
  });
  const blocks: [string, LayerEntry][] = [
    ["stat", entry("stat", { number: parseStatNumber("3.2x"), from: 0, label: "faster deploys", faces })],
    ["chips", entry("tag", { style: "chip", lines: ["KubeCon NA 2026", "Talk: an AI coach on Kubernetes"], faces })],
    ["lower third", entry("tag", { style: "name", lines: ["Adam Gordon Bell", "Developer Advocate, Pulumi"], faces })],
    [
      "terminal",
      entry("title-style", { style: "terminal", lines: ["$ kubectl apply -f coach.yaml", "agent created"], faces }),
    ],
    ["stamp", entry("title-style", { style: "stamp", lines: ["Salt Lake City", "Nov 2026"], faces })],
    ["later", entry("title-style", { style: "later", lines: ["2 hours later"], faces })],
  ];
  for (const [name, e] of blocks)
    it(`${name}: no op touches the face box, at any frame`, () => {
      let drawn = 0;
      for (let f = 0; f < 90; f += 2)
        for (const o of ops(e, (f / 30) * 1000)) {
          drawn++;
          expect(hits(box(o), faceRect)).toBe(false);
        }
      expect(drawn).toBeGreaterThan(0);
    });
  it("stands the terminal beside the head, at least 0.38 of the width, with text at least 2.6% of the height", () => {
    const e = entry("title-style", {
      style: "terminal",
      lines: ["$ kubectl get pods", "coach-7f9 Running"],
      faces,
    });
    const os = ops(e, 2500);
    const panel = os.find((o) => o.kind === "fill")!;
    const txt = os.find((o) => o.kind === "text")!;
    expect(panel.dst.w).toBeGreaterThanOrEqual(0.38 * W - 1);
    expect(panel.dst.x + panel.dst.w).toBeLessThanOrEqual(faceRect.x0);
    // beside, not under the chin
    expect(panel.dst.y).toBeLessThan(faceRect.y1);
    expect(0.7 * txt.size).toBeGreaterThanOrEqual(0.026 * H - 0.5);
  });
  it("tags come in three looks, the pill by default, and keep clear of the face in each", () => {
    expect(act("tag", { _target: "A", look: "bare" }).look).toBe("bare");
    expect(() => act("tag", { _target: "A", look: "neon" })).toThrow(/look=/);
    for (const look of ["edge", "pill", "bare"]) {
      const e = entry("tag", {
        style: "chip",
        lines: ["KubeCon NA 2026", "Talk: an AI coach on Kubernetes"],
        faces,
        look,
      });
      const os = ops(e, 2000);
      expect(os.length).toBeGreaterThan(0);
      for (const o of os) expect(hits(box(o), faceRect)).toBe(false);
      expect(os.some((o) => o.kind === "fill")).toBe(look !== "bare");
    }
  });
  it("font=serif sets chips in DM Serif Display, on a roomier plate, and is for chips only", () => {
    expect(act("tag", { _target: "A", font: "serif" }).font).toBe("serif");
    expect(act("tag", { _target: "A" }).font).toBeUndefined();
    expect(() => act("tag", { _target: "A", font: "script" })).toThrow(/font=/);
    expect(() => act("tag", { name: "A", role: "B", font: "serif" })).toThrow(/font=/);
    const lines = ["KubeCon NA 2026"];
    const sans = ops(entry("tag", { style: "chip", lines, faces }), 2000);
    const serif = ops(entry("tag", { style: "chip", lines, faces, font: "serif" }), 2000);
    const fontOf = (os: typeof sans) => os.filter((o) => o.kind === "text").map((o) => (o as { font: string }).font);
    expect(fontOf(sans)).toEqual(["Montserrat-Bold.ttf"]);
    expect(fontOf(serif)).toEqual(["DMSerifDisplay-Regular.ttf"]);
    for (const o of serif) expect(hits(box(o), faceRect)).toBe(false);
  });
  it("draws nothing before its entry is shaped, and the components are native", () => {
    const e = {
      component: "stat",
      startMs: 0,
      endMs: 3000,
      props: { number: parseStatNumber("3x"), from: 0 },
    } as unknown as LayerEntry;
    expect(ops(e, 1000)).toEqual([]);
    for (const c of ["stat", "tag", "title-style"]) expect(SUPPORTED.has(c)).toBe(true);
  });
});

describe("a vertical (9:16) frame with a close face", () => {
  // a webcam take cropped to 9:16: the face fills the middle of the frame, with no room beside it
  const PW = 1080;
  const PH = 1920;
  const PF = { x: 0.24, y: 0.2, w: 0.52, h: 0.3 };
  const pfaces = { "host.mp4": [0, 1000, 2000, 3000].map((tMs) => ({ tMs, ...PF })) };
  const pface = { x0: PF.x * PW, x1: (PF.x + PF.w) * PW, y0: PF.y * PH, y1: (PF.y + PF.h) * PH };
  const pops = (e: LayerEntry, tMs: number): Op[] => titleOps(e, where, tMs, ctx(PW, PH));
  // the blocks that stand beside the head on a landscape frame: on a portrait one, centred under the chin
  const chips = ["KubeCon NA 2026", "Talk: an AI coach on Kubernetes"];
  const under: [string, LayerEntry][] = [
    ...["pill", "edge", "bare"].map((look): [string, LayerEntry] => [
      `chips (${look})`,
      entry("tag", { style: "chip", lines: chips, faces: pfaces, look }),
    ]),
    ["later", entry("title-style", { style: "later", lines: ["2 hours later", "Salt Lake City"], faces: pfaces })],
    [
      "terminal",
      entry("title-style", {
        style: "terminal",
        lines: ["$ kubectl apply -f coach.yaml", "deployment.apps/coach created"],
        faces: pfaces,
      }),
    ],
    [
      "terminal (panel=off)",
      entry("title-style", { style: "terminal", lines: ["$ kubectl get pods"], faces: pfaces, panel: false }),
    ],
  ];
  const blocks: [string, LayerEntry][] = [
    [
      "stat",
      entry("stat", { number: parseStatNumber("100%"), from: 0, label: "of races won by Malcolm", faces: pfaces }),
    ],
    [
      "lower third",
      entry("tag", { style: "name", lines: ["Adam Gordon Bell", "Developer Advocate, Pulumi"], faces: pfaces }),
    ],
    ...under,
    ["stamp", entry("title-style", { style: "stamp", lines: ["Salt Lake City", "Nov 2026"], faces: pfaces })],
  ];
  for (const [name, e] of under)
    it(`${name}: centred under the chin`, () => {
      const os = pops(e, 2500);
      expect(os.length).toBeGreaterThan(0);
      const bs = os.map(box);
      for (const b of bs) expect(b.y0).toBeGreaterThan(pface.y1);
      const mid = (Math.min(...bs.map((b) => b.x0)) + Math.max(...bs.map((b) => b.x1))) / 2;
      expect(Math.abs(mid - PW / 2)).toBeLessThan(0.1 * PW);
    });
  for (const [name, e] of blocks)
    it(`${name}: inside the frame and off the face, at any frame`, () => {
      let drawn = 0;
      for (let f = 0; f < 90; f += 2)
        for (const o of pops(e, (f / 30) * 1000)) {
          drawn++;
          const b = box(o);
          expect(hits(b, pface)).toBe(false);
          expect(b.x0).toBeGreaterThanOrEqual(0);
          expect(b.x1).toBeLessThanOrEqual(PW);
          expect(b.y1).toBeLessThanOrEqual(PH);
        }
      expect(drawn).toBeGreaterThan(0);
    });
  it("puts the stat under the chin, centred, still big", () => {
    const e = entry("stat", {
      number: parseStatNumber("100%"),
      from: 0,
      label: "of races won by Malcolm",
      faces: pfaces,
    });
    const num = pops(e, 2500).find((o) => o.kind === "text")!;
    const b = box(num);
    expect(b.y0).toBeGreaterThan(pface.y1);
    expect(Math.abs((b.x0 + b.x1) / 2 - PW / 2)).toBeLessThan(0.12 * PW);
    expect(0.7 * num.size).toBeGreaterThanOrEqual(0.07 * PH - 1);
  });
});
