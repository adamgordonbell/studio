/** client-transport-tick.test.ts — one frame of playback: what moves, and what it asks for. */
import { describe, expect, it } from "vitest";
import { nextComp, nextPlay, nextSrc, scheduleClock, sounds, type Clock, type CompInputs, type Going, type Play, type PlayEvent } from "../client/transport-tick.js";
import { asComp, asSeq } from "../lib/clock-types.js";

const SEGS: CompInputs["segs"] = [{ playable: true, outStart: asComp(0), outEnd: asComp(50) }, { playable: false }, { playable: true, outStart: asComp(50), outEnd: asComp(200) }];
const at = (head: number, ended = false): Clock => ({ head, pos: head, ended });
/** A 60 s window from 0 of a 200 s composition. */
const frame = (now: Clock, o: Partial<CompInputs> = {}) => nextComp({
  headC: asComp(0), sel: 0, stopAtC: null, stoppedAtEnd: false, loadingNext: false, winC0: 0, winC1: 60, total: 200, segs: SEGS, audRange: null, audLoop: false, follow: null, ...o,
}, now);
const band = (a: number, b: number) => ({ audRange: [asComp(a), asComp(b)] as const, stopAtC: asComp(b) });
const PAINT = { kind: "paint" };

describe("the composition", () => {
  it("moves the head, and selects the clip under it", () => {
    expect(frame(at(55))).toEqual({ state: { headC: 55, sel: 2, stopAtC: null, stoppedAtEnd: false, loadingNext: false }, effects: [PAINT] });
  });
  it("asks once for the next window, a few seconds before this one runs out", () => {
    expect(frame(at(55.9)).effects).toEqual([PAINT]);
    expect(frame(at(56))).toMatchObject({ state: { loadingNext: true }, effects: [{ kind: "page", from: 60 }, PAINT] });
    expect(frame(at(59.9), { loadingNext: true }).effects).toEqual([PAINT]);
  });
  it("stops at the end of the last window, and not before", () => {
    expect(frame(at(59.9), { total: 60 }).effects).toEqual([PAINT]);
    expect(frame(at(60, true), { total: 60 })).toMatchObject({ state: { headC: 60, stoppedAtEnd: false }, effects: [{ kind: "stop" }, PAINT] });
  });
  it("an armed range parks the head on its end, selecting nothing new", () => {
    expect(frame(at(51.02), band(10, 51))).toEqual({
      state: { headC: 51, sel: 0, stopAtC: null, stoppedAtEnd: true, loadingNext: false }, effects: [{ kind: "stop" }, { kind: "bounded", at: 51, loop: false }, PAINT],
    });
  });
  it("one that loops goes round from its start", () => {
    expect(frame(at(20.01), { ...band(10, 20), audLoop: true })).toMatchObject({
      state: { headC: 10, stoppedAtEnd: false }, effects: [{ kind: "stop" }, { kind: "bounded", at: 20, loop: true }, { kind: "replay", from: 10 }, PAINT],
    });
  });
  it("the audio ending a hair before the range does still counts", () => {
    expect(frame(at(59.99, true), { ...band(10, 60), total: 60 }).state).toMatchObject({ stopAtC: null, stoppedAtEnd: true });
  });
  it("following, the fold lane is centred when the head nears either edge", () => {
    const x = (t: number) => t * 100, centre = (head: number, scrollX: number) => frame(at(head), { follow: { width: 1000, scrollX, x } }).effects;
    expect(centre(5, 0)).toEqual([PAINT]);
    expect(centre(9.5, 0)).toEqual([{ kind: "centre", x: 950 }, PAINT]);
    expect(centre(5, 450)).toEqual([{ kind: "centre", x: 500 }, PAINT]);
    expect(frame(at(5), { follow: { width: 1000, scrollX: 450, x: () => -1 } }).effects).toEqual([PAINT]);
  });
});

it("a client schedule starts anywhere in its window, runs at the rate, and holds at its end", () => {
  const on = { startHeadC: 70, startCtx: 5, dur: 50, behind: false };
  expect(scheduleClock(on, 4, 1, 60)).toEqual({ head: 70, pos: 10, ended: false });
  expect(scheduleClock(on, 15, 2, 60)).toEqual({ head: 90, pos: 30, ended: false });
  expect(scheduleClock(on, 500, 1, 60)).toEqual({ head: 120, pos: 60, ended: true });
});

it("a schedule put behind another counts up to its start, so the head goes on through the join", () => {
  const next = { startHeadC: 60, startCtx: 65, dur: 60, behind: true };
  expect(scheduleClock(next, 62, 1, 60)).toEqual({ head: 57, pos: -3, ended: false });
  expect(scheduleClock(next, 66, 1, 60)).toEqual({ head: 61, pos: 1, ended: false });
});

it("the source panel holds still until the head nears an edge, and pages its audio", () => {
  const s = { srcCenter: asSeq(105), srcLoadingNext: false }, src = (pos: number) => nextSrc(s, { head: 100 + pos, pos, ended: false }, { s0: 100, s1: 160 }, { w0: 100, w1: 110 });
  expect(src(5)).toEqual({ state: { srcHead: 105, srcCenter: 105, srcLoadingNext: false }, effects: [] });
  expect(src(9.5).state.srcCenter).toBeCloseTo(113.7);
  expect(src(59.8)).toMatchObject({ state: { srcLoadingNext: true }, effects: [{ kind: "page", from: 160 }] });
});

it("which transport is on: one at a time, silent until its audio is in", () => {
  const steps = (...evs: [Going["on"], PlayEvent][]): Play => evs.reduce<Play>((now, [on, ev]) => nextPlay(now, on, ev), null);
  expect(steps(["comp", "ask"])).toEqual({ on: "comp", sounding: false });
  expect(sounds(steps(["comp", "ask"], ["comp", "sound"]), "comp")).toBe(true);
  expect(steps(["comp", "ask"], ["comp", "stop"], ["comp", "sound"]), "stopped before its audio came").toBeNull();
  expect(steps(["comp", "ask"], ["src", "ask"], ["comp", "sound"]), "overtaken").toEqual({ on: "src", sounding: false });
  expect(steps(["src", "ask"], ["src", "sound"], ["comp", "stop"]), "the other one's stop").toEqual({ on: "src", sounding: true });
});
