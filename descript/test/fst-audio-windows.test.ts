/** The windows the editor's waveforms and audio are read through (cli/fst/audio-windows.ts), on two small files. */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { peaksFromPcmRemapped, readMixWindowRemapped, readSeqWindow, renderCompWindow } from "../cli/fst/audio-windows.js";
import { PEAKS_CACHE_SR as SR } from "../lib/audio/wav-peaks.js";
import { asTrack } from "../lib/clock-types.js";
import type { TrackSource } from "../lib/fst/source-model.js";
import type { ViewSegment } from "../lib/fst/types.js";
import type { TrackTau } from "../lib/types.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-windows-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
/** Four seconds of decoded audio, second n holding `levels[n]`. */
const pcm = (name: string, levels: number[]): string => {
  const file = path.join(dir, `${name}.f32`);
  fs.writeFileSync(file, Buffer.from(Float32Array.from({ length: levels.length * SR }, (_, i) => levels[Math.floor(i / SR)]).buffer));
  return file;
};
const clip = (offset: number, duration: number) => ({ id: `c${offset}`, text: { string: "" }, audioSegment: { mediaRefId: "r", offset, duration, gain: 1, speed: 1 } }) as unknown as TrackTau;
const spacer = (duration: number) => ({ id: "s", text: { string: "" }, audioSegment: { offset: 0, duration, gain: 0, speed: 1 } }) as unknown as TrackTau;
const a = pcm("a", [0.1, 0.2, 0.3, 0.4]);
const b = pcm("b", [0.5, 0.5, 0.5, 0.5]);
const at = (x: Float32Array, second: number) => Number(x[Math.round((second + 0.5) * SR)].toFixed(3));
const s = asTrack;

describe("readSeqWindow", () => {
  it("reads each clip's own stretch of the file, at its place on the sequence", () => {
    const w = readSeqWindow(a, [clip(2, 1), clip(0, 1)], s(0), s(2), SR);
    expect(w).toHaveLength(2 * SR);
    expect([at(w, 0), at(w, 1)]).toEqual([0.3, 0.1]);
  });
  it("no clips at all is the file itself; clips that play nothing are silence", () => {
    expect(at(readSeqWindow(a, [], s(3), s(4), SR), 0)).toBe(0.4);
    const silent = readSeqWindow(a, [spacer(4)], s(0), s(4), SR);
    expect(silent).toHaveLength(4 * SR);
    expect(silent.every((x) => x === 0)).toBe(true);
  });
  it("past the end of the clips it keeps its length", () => {
    const w = readSeqWindow(a, [clip(0, 1)], s(0), s(3), SR);
    expect(w).toHaveLength(3 * SR);
    expect([at(w, 0), at(w, 2)]).toEqual([0.1, 0]);
  });
});

describe("several tracks", () => {
  const tracks: TrackSource[] = [{ path: a, taus: [clip(1, 1)] }, { path: b, taus: [clip(0, 4)] }];
  it("a mix is each on the sequence clock, scaled by the number of tracks", () => {
    const w = readMixWindowRemapped(tracks, s(0), s(2), SR);
    expect(at(w, 0)).toBeCloseTo((0.2 + 0.5) / Math.SQRT2, 3);
    expect(at(w, 1)).toBeCloseTo(0.5 / Math.SQRT2, 3);
  });
  it("the peaks are the outermost of all tracks, bin by bin", () => {
    expect(peaksFromPcmRemapped(tracks, s(0), s(2), 2).map(([, hi]) => Number(hi.toFixed(3)))).toEqual([0.5, 0.5]);
    expect(peaksFromPcmRemapped([tracks[0]], s(0), s(2), 2).map(([, hi]) => Number(hi.toFixed(3)))).toEqual([0.2, 0]);
  });
  it("no tracks: silence as long as was asked for, so what plays after it keeps its time", () => {
    expect(readMixWindowRemapped([], s(0), s(2), SR)).toEqual(new Float32Array(2 * SR));
    expect(peaksFromPcmRemapped([], s(0), s(2), 2)).toEqual([]);
  });
});

it("a composition window: each clip from its own ref's audio, pauses as silence", () => {
  const seg = (x: object) => ({ playable: true, speed: 1, ...x }) as unknown as ViewSegment;
  const wav = renderCompWindow(
    (ref) => [{ path: ref === "narration" ? b : a, taus: [] }],
    [
      seg({ type: "kept", outStart: 0, outEnd: 1, sourceStart: 3 }),
      seg({ type: "silence", outStart: 1, outEnd: 2 }),
      seg({ type: "kept", outStart: 2, outEnd: 3, sourceStart: 0, sourceId: "narration" }),
      seg({ type: "kept", outStart: 3, outEnd: 4, sourceStart: 0, speed: 2 }),
    ],
    0,
    4,
  );
  const pcm16 = (second: number) => Number((wav.readInt16LE(44 + 2 * Math.round((second + 0.25) * SR)) / 32768).toFixed(2));
  expect([0, 1, 2].map(pcm16)).toEqual([0.4, 0, 0.5]);
  expect([3, 4].map(pcm16), "one second at double speed is two seconds of the file, as recorded").toEqual([0.1, 0.2]);
});
