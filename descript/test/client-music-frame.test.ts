/** client-music-frame.test.ts — Music mode's canvas as data: what is where, what a press takes, and how far a drag
 *  goes. A bed of two passes of a loop of four 2 s bars, then an ending that lands a bar in. */
import { describe, expect, it } from "vitest";
import { asComp, asRef, plus } from "../lib/clock-types.js";
import { bedAlong, landingBy, lineEnds } from "../lib/fst/music-landing.js";
import { bedsHeld, clampCam, gridOf, lengthBy, levelBy, moveBy, musicFrame, musicHitAt, shiftBy, OVERVIEW_H, type FrameInput, type Held } from "../client/music-frame.js";
import { landingOf, type MusicBed, type MusicLayer } from "../lib/fst/music-view.js";
import type { HeardWord, VoiceClip } from "../lib/fst/voice-lane.js";

const layer = (id: string, start: number, long: number, file = "riff 120bpm.wav"): MusicLayer => ({ id, name: file.slice(0, 4), ref: file, file, media: 16, start: asComp(start), end: asComp(start + long), offset: asRef(0), duration: long, speed: 1, gain: 0.5, line: [], fadeIn: 0, fadeOut: 0, caret: "x" } as unknown as MusicLayer);
const bed = (start: number): MusicBed => ({
  id: `b${start}`, start: asComp(start), end: asComp(start + 22), ending: 2,
  layers: [layer("l1", start, 8), layer("l2", start + 8, 8), layer("l3", start + 16, 6, "ring 120bpm.wav")],
  loop: { from: 0, to: 1, ref: "riff 120bpm.wav", step: { seconds: 2, of: "bar" }, restart: asRef(0), limit: asRef(8) },
} as unknown as MusicBed);
const word = (tauId: string, text: string, start: number, end: number): HeardWord => ({ tauId, text, start: asComp(start), end: asComp(end) });
const clip = (tauId: string, start: number, end: number, space = 0): VoiceClip => ({ tauId, start: asComp(start), end: asComp(end), gap: space ? `g${tauId}` : null, space, first: start === 0 });
const ONE = bed(10), cam = { pxps: 50, left: 0 };
// "home." ends where the bed lands
const words = [word("a", "one", 0.5, 1), word("a", "two", 12.1, 12.5), word("b", "three", 16.03, 16.4), word("b", "home.", 27.6, 28), word("b", "Then", 29, 29.4)];
const clips = [clip("a", 0, 15), clip("b", 16, 60, 1)];
const input = (held: Held | null = null, over: Partial<FrameInput> = {}): FrameInput => ({ cam, size: { w: 1000, h: 500 }, words, clips, beds: [ONE], total: asComp(60), end: asComp(60), head: asComp(5), held, measure: (t) => t.length * 7, ...over });

describe("bars and landings", () => {
  it("bars and beats run from the start of the bed to where it lands, over a join too", () => {
    const g = gridOf(ONE);
    expect(g.filter((x) => x.bar).map((x) => x.t)).toEqual([10, 12, 14, 16, 18, 20, 22, 24, 26, 28]);
    expect(g).toHaveLength(37);
    expect(gridOf({ ...ONE, loop: { ...ONE.loop, step: null } })).toEqual([]);
  });
  it("a line ends where somebody stops, and a landing is by the nearest", () => {
    expect(lineEnds(words).map((e) => e.line.split(" ").at(-1))).toEqual(["one", "two", "three", "home.", "Then"]);
    expect(landingOf(ONE)).toBe(28);
    expect(landingBy(ONE, lineEnds(words))).toMatchObject({ t: 28, off: 0 });
    expect(landingBy(ONE, [{ t: asComp(3), line: "one" }])).toMatchObject({ t: 28, off: null });
  });
});

describe("drags", () => {
  it("a bed goes to a word with its start or its landing, whichever is nearer, and free just as far as the pointer", () => {
    expect(moveBy(ONE, 100, cam, { words, clips }, asComp(60), false)).toEqual({ by: expect.closeTo(2.1, 6) as number, snap: { at: 12.1, says: "starts with “two”" } });
    expect(moveBy(ONE, 48, cam, { words, clips }, asComp(60), false)).toMatchObject({ by: expect.closeTo(1, 6) as number, snap: { says: "lands with “Then”" } });
    expect(moveBy(ONE, 100, cam, { words, clips }, asComp(60), true)).toEqual({ by: 2, snap: null });
    expect(moveBy(ONE, -9000, cam, { words: [], clips: [] }, asComp(60), false).by).toBe(-10);
  });
  it("a clip's first word goes to a bar from farther than to a beat; never past the clip before", () => {
    const g = gridOf(ONE), go = (px: number, free = false) => shiftBy(clips[1], words[2].start, px, cam, g, free);
    expect(go(92)).toMatchObject({ by: expect.closeTo(1.97, 6) as number, snap: { at: 18, says: "on the bar" } });
    expect(go(27)).toMatchObject({ by: expect.closeTo(0.47, 6) as number, snap: { says: "on the beat" } });
    expect(go(33).snap).toBeNull();
    expect(go(92, true)).toEqual({ by: expect.closeTo(1.84, 6) as number, snap: null });
    expect(go(-500)).toEqual({ by: -1, snap: null });
    // three words in, two bars of space are not a bar line
    const mid = shiftBy(clips[1], asComp(16.9), 203, cam, g, false, 2);
    expect(mid).toMatchObject({ by: 4, snap: { at: 20.9, says: expect.stringContaining("2 bars more") as string } });
  });
  it("whole bars take along a bed that landed on a later line; other shifts, and beds that did not, are left", () => {
    expect(bedAlong([ONE], words, clips[1], 4)?.id).toBe("b10");
    expect(bedAlong([ONE], words, clips[1], -2)?.id).toBe("b10");
    expect(bedAlong([ONE], words, clips[1], 1.5)).toBeNull();
    expect(bedAlong([ONE], words, clips[1], 0)).toBeNull();
    expect(bedAlong([ONE], words.filter((w) => w.text !== "home."), clips[1], 4)).toBeNull();
    expect(bedAlong([ONE], words, clip("c", 28.5, 60), 4), "the line is before the space").toBeNull();
  });
  it("an end goes by whole bars, to one bar at least, and says when it stops", () => {
    expect(lengthBy(ONE, "end", 130, cam)).toEqual({ by: 2 });
    expect(lengthBy(ONE, "start", -130, cam)).toEqual({ by: 2 });
    expect(lengthBy(ONE, "end", -5000, cam)).toMatchObject({ by: -14, why: "that is as short as it gets" });
    expect(lengthBy(ONE, "start", -5000, cam)).toMatchObject({ by: 10, why: "it starts with the episode" });
  });
  it("a level goes by tenths of a dB, up is louder, and a nudge is nothing", () => {
    expect([levelBy(1, 442), levelBy(-10, 442) > 1, levelBy(10, 442) < 1]).toEqual([1, true, true]);
  });
});

describe("the frame", () => {
  it("shows what a drag would do: the clip and what is after it, and beds begun later, not the one it is over", () => {
    const later = bed(40), held: Held = { on: "clip", clip: clips[1], by: 2, grid: gridOf(ONE), snap: null, goes: null };
    expect(bedsHeld([ONE, later], held).map((b) => b.start)).toEqual([10, 42]);
    const f = musicFrame(input(held));
    expect(f.voice.clips.map((c) => [c.x, c.held])).toEqual([[0, false], [900, true]]);
    expect(f.voice.spaces.map((s) => [s.x, s.w, s.says])).toEqual([[750, 150, "3.00 s"]]);
    expect(f.grid.length).toBeGreaterThan(10);
  });
  it("a landing is on its line, and off it once the line has gone", () => {
    const wide = { size: { w: 3000, h: 500 } }, land = (held: Held | null) => musicFrame(input(held, wide)).music.beds[0].landing;
    expect(land(null)).toMatchObject({ x: 1400, on: true, says: "on the line" });
    expect(land({ on: "clip", clip: clips[1], by: 1.5, grid: [], snap: null, goes: null })).toMatchObject({ on: false, says: "1.50 s before the line ends" });
    expect(land({ on: "bed", bed: ONE, by: plus(asComp(0), 0.5), snap: null })).toMatchObject({ on: false });
  });
  it("text does not run over a space, but for one word with no room of its own", () => {
    const near = Array.from({ length: 12 }, (_, i) => word("a", "syllables", i * 1.2, i * 1.2 + 1)), f = musicFrame(input(null, { words: [...near, word("b", "after", 16, 16.4)], cam: { pxps: 20, left: 0 } }));
    for (const t of f.voice.text.filter((q) => q.x < 300 && q.text.includes(" "))) expect(t.x + t.text.length * 7).toBeLessThanOrEqual(300);
    expect(f.voice.text.find((t) => t.text === "after")?.x).toBe(320);
  });
  it("what is under the pointer: an end from 8 px outside to 16 inside, the volume line, the bed, a clip, its space", () => {
    const f = musicFrame(input(null, { size: { w: 2000, h: 500 } })), y = f.music.y + f.music.h - 10, line = f.music.beds[0].line[0].y, kind = (x: number, at: number) => { const t = musicHitAt(f, x, at); return t.kind === "edge" ? t.edge : t.kind; };
    expect([kind(493, y), kind(515, y), kind(530, y), kind(530, line + 9), kind(1590, y), kind(1620, y)]).toEqual(["start", "start", "bed", "line", "end", "empty"]);
    expect([musicHitAt(f, 760, f.voice.y + 5), musicHitAt(f, 100, f.voice.y + 5)]).toMatchObject([{ kind: "clip", space: true, clip: { tauId: "b" } }, { kind: "clip", space: false, clip: { tauId: "a" } }]);
    expect(kind(1000, OVERVIEW_H - 2)).toBe("overview");
  });
  it("the camera stays on the episode, and does not go farther out than all of it", () => {
    expect(clampCam({ pxps: 0.1, left: 999 }, 1000, 96)).toEqual({ pxps: 10, left: 0 });
    expect(clampCam({ pxps: 100, left: 999 }, 1000, 96).left).toBe(88);
  });
});
