/** Two decodes at once in one process (lib/audio/decode-rms.ts), as two worker threads make them. ffmpeg is a stand-in. */
import fs from "node:fs";
import { afterAll, expect, it, vi } from "vitest";

const cache = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/decode-rms-${process.pid}-${Date.now()}`;
  process.env.STUDIO_AUDIO_CACHE = dir;
  return dir;
});
/** Writes a tenth of a second at the level the source's name says, then does `during`. */
const ffmpeg = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<object>()),
  execSync: (line: string) => {
    const [, from, to] = /-i "([^"]+)".* "([^"]+)"/.exec(line) ?? [];
    if (from === "broken") { fs.writeFileSync(to, "half"); throw new Error("ffmpeg failed"); }
    fs.writeFileSync(to, Buffer.from(new Float32Array(4410).fill(Number(from)).buffer));
    const { during } = ffmpeg;
    ffmpeg.during = undefined;
    during?.();
  },
}));
const { computeRMS } = await import("../lib/audio/decode-rms.js");
afterAll(() => fs.rmSync(cache, { recursive: true, force: true }));

const level = (rms: Float64Array) => [rms.length, ...new Set(rms)];

it("each reads its own sound", () => {
  let second: Float64Array | undefined;
  ffmpeg.during = () => { second = computeRMS("0.25"); };
  expect(level(computeRMS("0.5"))).toEqual([10, 0.5]);
  expect(second && level(second)).toEqual([10, 0.25]);
});

it("nothing is left behind, a decode that fails included", () => {
  expect(() => computeRMS("broken")).toThrow("ffmpeg failed");
  expect(fs.readdirSync(cache)).toEqual([]);
});
