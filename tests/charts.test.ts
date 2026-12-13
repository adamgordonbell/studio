import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { VERB_REGISTRY } from "../src/verb-registry";
import type { AnchorRef, Phrase, Token } from "../src/types/timeline";
import type { ChartAction } from "../src/types/chart";
import { parseChartCsv, parseChartValue, parseInlineChart } from "../src/verbs-chart";
import { stampChartData } from "../src/compiler/chart-data";
import { chartProps } from "../src/planner/chart-block";
import {
  formatChartValue,
  headOf,
  mix,
  monotoneCurve,
  niceTicks,
  placeCard,
  ROOM,
  sweepTo,
} from "../src/compositor/chart-layout";
import { CHART_T, chartOps, chartRuns, type ChartContext } from "../src/compositor/chart";
import type { ShapedLine } from "../src/compositor/type-layout";
import type { FillOp, PathOp, TextOp } from "../src/compositor/types";
import type { LayerEntry } from "../src/types/composition";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;
const chart = (args: Record<string, string>) => VERB_REGISTRY.chart.toAction(anchor, args) as ChartAction;

describe("chart verb", () => {
  it("reads pairs: one unnamed series, the format from the values", () => {
    const a = chart({ _target: "bar On demand=31% / Daily=27% / Weekly=22.5%" });
    expect(a.kind).toBe("bar");
    expect(a.table!.series).toEqual([""]);
    expect(a.table!.rows.map((r) => r.label)).toEqual(["On demand", "Daily", "Weekly"]);
    expect(a.table!.rows[2].values[0]).toEqual({ v: 22.5, text: "22.5%" });
    expect(a.table!.format).toEqual({ prefix: "", suffix: "%", decimals: 1, commas: false });
  });
  it("reads a small table: the header names the series, a blank cell is a gap", () => {
    const a = chart({ _target: "line Year | Adam | Malcolm / 2019 | 2:58 | 2:49 / 2020 | | 2:47", time: "h:mm" });
    expect(a.table!.series).toEqual(["Adam", "Malcolm"]);
    expect(a.table!.rows[0].values[0]).toEqual({ v: 2 * 3600 + 58 * 60, text: "2:58" });
    expect(a.table!.rows[1].values[0]).toBeNull();
    expect(a.table!.format.clock).toBe("h:mm");
  });
  it("names a CSV for the compile to read", () => {
    const a = chart({ _target: "line race.csv", time: "h:mm" });
    expect(a.csv).toBe("race.csv");
    expect(a.table).toBeUndefined();
    expect(a.time).toBe("h:mm");
  });
  it("takes its options and refuses what it does not know", () => {
    const a = chart({
      _target: "bar A=1 / B=2",
      title: "T",
      highlight: "b",
      at: "word",
      place: "full",
      theme: "light",
      dir: "columns",
      numbers: "mono",
      draw: "0.9",
    });
    expect([a.title, a.highlight, a.at, a.place, a.theme, a.dir, a.numbers, a.draw]).toEqual([
      "T",
      "b",
      "word",
      "full",
      "light",
      "columns",
      "mono",
      0.9,
    ]);
    expect(() => chart({ _target: "bar A=1", colour: "red" })).toThrow(/colour=/);
    expect(() => chart({ _target: "pie A=1" })).toThrow(/kind first/);
    expect(() => chart({ _target: "bar A=1", place: "top" })).toThrow(/place=/);
    expect(() => chart({ _target: "bar X | A | B / x | 1 | 2" })).toThrow(/line chart/);
    expect(() => chart({ _target: "bar A=1 / B=2", highlight: "C" })).toThrow(/"A", "B"/);
    expect(() => chart({ _target: "bar A=1", at: "word" })).toThrow(/needs highlight=/);
    expect(() => chart({ _target: "bar A" })).toThrow(/label=value/);
  });
  it("lets a line chart highlight a series", () => {
    expect(() => chart({ _target: "line Y | Adam | Malcolm / 1 | 2 | 3", highlight: "malcolm" })).not.toThrow();
  });
});

describe("chart values", () => {
  it("parses numbers with what goes round them, and clock times", () => {
    expect(parseChartValue("$1,200.50")).toMatchObject({ v: 1200.5, prefix: "$", decimals: 2, commas: true });
    expect(parseChartValue("2:41:10")).toMatchObject({ v: 9670, clock: "h:mm:ss" });
    expect(parseChartValue("27:40")).toMatchObject({ v: 1660, clock: "m:ss" });
    expect(parseChartValue("2:41", "h:mm")).toMatchObject({ v: 9660, clock: "h:mm" });
    expect(parseChartValue(" ")).toBeNull();
    expect(() => parseChartValue("1 to 2")).toThrow(/more than one/);
  });
  it("formats as the table writes", () => {
    expect(formatChartValue(1234.5, { prefix: "$", suffix: "k", decimals: 1, commas: true })).toBe("$1,234.5k");
    expect(formatChartValue(9670, { prefix: "", suffix: "", decimals: 0, commas: false, clock: "h:mm:ss" })).toBe(
      "2:41:10",
    );
    expect(formatChartValue(1660, { prefix: "", suffix: "", decimals: 0, commas: false, clock: "m:ss" })).toBe("27:40");
  });
  it("reads a CSV: header, quoted cells, comments", () => {
    const t = parseChartCsv('# race\nYear,Adam,"Malcolm, M."\n2019,27:40,26:10\n2020,27:01,\n');
    expect(t.series).toEqual(["Adam", "Malcolm, M."]);
    expect(t.rows[1].values[1]).toBeNull();
    expect(parseInlineChart("A=1 / B=2").rows).toHaveLength(2);
  });
});

describe("chart geometry", () => {
  it("picks round ticks, and whole clock units for times", () => {
    expect(niceTicks(3, 97, 3).ticks).toEqual([0, 50, 100]);
    expect(niceTicks(0, 93, 5).ticks).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(9420, 10680, 5, true).ticks).toEqual([9000, 9600, 10200, 10800]);
  });
  it("draws a monotone curve that never overshoots its points", () => {
    const pts: [number, number][] = [
      [0, 10],
      [1, 10],
      [2, 0],
      [3, 0],
    ];
    const c = monotoneCurve(pts);
    expect(Math.max(...c.map((q) => q[1]))).toBeLessThanOrEqual(10 + 1e-9);
    expect(Math.min(...c.map((q) => q[1]))).toBeGreaterThanOrEqual(-1e-9);
    const half = sweepTo(c, 1.5);
    expect(half[half.length - 1][0]).toBeCloseTo(1.5);
    expect(sweepTo(c, -1)).toEqual([]);
  });
  it("puts the card beside the head on the side with more room, or across the frame", () => {
    const head = headOf([{ x: 1100, y: 300, w: 300, h: 380 }])!;
    const p = placeCard("auto", head, 1920, 1080, () => 500);
    expect(p.side).toBe("left");
    expect(p.box.x + p.box.w).toBeLessThan(head.x0);
    expect(placeCard("right", head, 1920, 1080, () => 500).side).toBe("right");
    expect(placeCard("full", head, 1920, 1080, () => 500).box).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
    const portrait = placeCard("auto", undefined, 1080, 1920, () => 700);
    expect(portrait.box.y).toBeGreaterThan(960);
  });
  it("on a 9:16 frame with a close face, keeps the card under the chin and inside the frame", () => {
    // a webcam take cropped to 9:16: the face box runs down to 0.52 of the height
    const head = headOf([{ x: 300, y: 420, w: 480, h: 580 }])!;
    const p = placeCard("auto", head, 1080, 1920, () => 800);
    expect(p.box.y).toBeGreaterThanOrEqual(head.y1);
    expect(p.box.y + p.box.h).toBeLessThanOrEqual(1920 - ROOM.marginY * 1920 + 1e-6);
    expect(p.box.h).toBeGreaterThanOrEqual(0.22 * 1920);
    // a face high in the frame (Oren's framing) leaves the card where it was
    const high = headOf([{ x: 380, y: 300, w: 320, h: 380 }])!;
    expect(placeCard("auto", high, 1080, 1920, () => 700).box).toEqual(
      placeCard("auto", undefined, 1080, 1920, () => 700).box,
    );
  });
  it("mixes colours", () => {
    expect(mix("#000000", "#ffffff", 0.5)).toBe("rgba(128,128,128,1)");
  });
});

const tokens = (words: string[], stepMs = 400): Token[] =>
  words.map((w, i) => ({ text: w, startMs: i * stepMs, endMs: i * stepMs + 300 }) as Token);

describe("chart planner", () => {
  it("times the highlight on its spoken word, or seconds into the chart", () => {
    const tk = tokens(["every", "year", "consistently", "he", "beat", "me"]);
    expect(chartProps({ highlight: "x", at: "beat" }, tk, {}, 0, 3000).highlightMs).toBe(1600);
    expect(chartProps({ highlight: "x", at: "1.5" }, tk, {}, 400, 3000).highlightMs).toBe(1900);
    expect(() => chartProps({ highlight: "x", at: "malcolm" }, tk, {}, 0, 3000)).toThrow(/not spoken/);
    expect(chartProps({ place: "full" }, tk, {}, 0, 3000).faces).toBeUndefined();
  });
  it("refuses a highlight that lands after the chart has gone", () => {
    const tk = tokens(["every", "year", "consistently", "he", "beat", "me"]);
    // the word search looks 1.5 s past the end: "beat" (1.6 s) is found, but the chart is gone by 1.0 s
    expect(() => chartProps({ highlight: "x", at: "beat" }, tk, {}, 0, 1000)).toThrow(/after the chart ends at 1.00s/);
    expect(() => chartProps({ highlight: "x", at: "3" }, tk, {}, 0, 3000)).toThrow(/after the chart ends/);
    expect(chartProps({ highlight: "x", at: "2.9" }, tk, {}, 0, 3000).highlightMs).toBe(2900);
  });
  it("fills in a CSV's table at compile", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "chart-csv-"));
    writeFileSync(path.join(dir, "deploys.csv"), "Month,Deploys\nJan,4\nApr,11\n");
    const action = chart({ _target: "bar deploys.csv", highlight: "Apr" });
    stampChartData([{ actions: [action] } as unknown as Phrase], dir);
    expect(action.table!.rows.map((r) => r.values[0]!.v)).toEqual([4, 11]);
    const bad = chart({ _target: "bar deploys.csv", highlight: "Dec" });
    expect(() => {
      stampChartData([{ actions: [bad] } as unknown as Phrase], dir);
    }).toThrow(/highlight="Dec"/);
  });
});

// --- a frame ---

/** A run of glyphs 0.6 em apart, ink 0.6 em wide, as `studio-render --shape` would answer it. */
function shaped(text: string, font: string): ShapedLine {
  return {
    text,
    font,
    capEm: 0.7,
    glyphs: Array.from(text).map((ch, i) => ({
      id: 30 + i,
      x: i * 0.6,
      ink: [0, 0.7, 0.6, 0.7] as [number, number, number, number],
    })),
  };
}
function entryOf(
  args: Record<string, string>,
  startMs = 0,
  endMs = 6000,
  extra: Record<string, unknown> = {},
): LayerEntry {
  const { anchor: _a, verb: _v, ...rest } = chart(args);
  const e = {
    startMs,
    endMs,
    component: "chart",
    props: { ...rest, durationMs: endMs - startMs, ...extra },
  } as unknown as LayerEntry;
  const runs = chartRuns(e);
  (e.props as Record<string, unknown>).shapes = Object.fromEntries(runs.map((r) => [r.key, shaped(r.text, r.font)]));
  return e;
}
const ctx: ChartContext = { width: 1920, height: 1080, fps: 30, sources: {}, picturesAt: () => [], accent: "#A78BFA" };
const base = { z: 9, layer: "chart", entry: 0 };
const fills = (ops: unknown[]) => ops.filter((o): o is FillOp => (o as FillOp).kind === "fill");
const texts = (ops: unknown[]) => ops.filter((o): o is TextOp => (o as TextOp).kind === "text");

describe("chart ops", () => {
  const args = { _target: "bar Jan=4 / Apr=11 / Jul=19 / Oct=32", title: "Deploys", highlight: "Oct", place: "full" };
  it("grows each bar from nothing, one after another, with its value counting up", () => {
    const e = entryOf(args);
    const at = (s: number) => chartOps(e, base, s * 1000, ctx);
    // full card: the frame's fill, then the bars (accent) grow
    const barW = (s: number) =>
      fills(at(s))
        .filter((f) => f.dst.h > 20 && f.color.includes("167,139,250"))
        .map((f) => f.dst.w);
    expect(fills(at(0.1))[0].dst).toMatchObject({ x: 0, y: 0, w: 1920, h: 1080 });
    const early = barW(CHART_T.barsAt + 0.2);
    expect(early.length).toBeGreaterThan(0);
    // settled, before the highlight (no at=: it lands as the build settles, plus CHART_T.highlightAfter)
    expect(barW(CHART_T.barsAt + 0.05).length).toBeLessThan(barW(1.5).length);
    expect(barW(1.5)).toHaveLength(4);
    expect(Math.max(...barW(1.5))).toBeGreaterThan(Math.max(...early));
    // a count-up string mid-grow, the value as written at the end
    const mid = texts(at(CHART_T.barsAt + 0.3)).map((t) => t.glyphs.length);
    expect(mid.length).toBeGreaterThan(0);
  });
  it("dims the rest and accents the highlighted row, on its time", () => {
    const e = entryOf(args, 0, 6000, { highlightMs: 3000 });
    const before = fills(chartOps(e, base, 2900, ctx));
    const after = fills(chartOps(e, base, 3600, ctx));
    const accentBars = (fs: FillOp[]) => fs.filter((f) => f.dst.h > 20 && f.color === "rgba(167,139,250,1)").length;
    expect(accentBars(before)).toBe(4);
    expect(accentBars(after)).toBe(1);
    // the band behind the row
    expect(after.some((f) => f.color.startsWith("rgba(167,139,250,0.1"))).toBe(true);
  });
  it("fades the card in and out, as one layer", () => {
    const e = entryOf(args);
    expect(chartOps(e, base, 0, ctx)).toEqual([]);
    const mid = chartOps(e, base, 3000, ctx);
    expect(mid.every((o) => o.layers?.[0].opacity === 1)).toBe(true);
    const out = chartOps(e, base, 5900, ctx);
    expect(out[0].layers?.[0].opacity).toBeLessThan(0.5);
    expect(chartOps(e, base, 6000, ctx)).toEqual([]);
  });
  it("draws a line on left to right, with the names at the start and the values at the end", () => {
    const e = entryOf({
      _target: "line Year | Adam | Malcolm / 2019 | 2:58 | 2:49 / 2020 | 2:55 | 2:47 / 2021 | 2:51 | 2:45",
      time: "h:mm",
      highlight: "2021",
    });
    const paths = (s: number) => chartOps(e, base, s * 1000, ctx).filter((o): o is PathOp => o.kind === "path");
    const reach = (s: number) =>
      Math.max(
        0,
        ...paths(s)
          .filter((p) => p.stroke)
          .map((p) => Math.max(...p.points.filter((_, i) => i % 2 === 0))),
      );
    const a = reach(CHART_T.lineAt + 0.4);
    const b = reach(CHART_T.lineAt + 1.0);
    const c = reach(CHART_T.lineAt + CHART_T.lineDraw + 0.1);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    // the highlighted point: a value chip once the build settles
    const late = texts(chartOps(e, base, 4500, ctx)).map((t) => t.glyphs.length);
    expect(late.filter((n) => n === 4).length).toBeGreaterThanOrEqual(4);
  });
  it("shapes every count-up string a bar shows, in tabular figures", () => {
    const e = entryOf(args);
    const runs = chartRuns(e).filter((r) => r.features?.includes("tnum"));
    expect(runs.some((r) => r.text === "32")).toBe(true);
    expect(runs.some((r) => r.text === "0")).toBe(true);
    expect(new Set(runs.map((r) => r.text)).size).toBeGreaterThan(20);
  });
});
