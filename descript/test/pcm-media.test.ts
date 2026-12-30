/** pcm-media.test.ts — a recording read off the editor's decoded copy is as loud as in a mix, whatever its channels. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import { decodeAsMixed } from "../lib/audio/mixdown-media.js";
import { PcmMedia } from "../lib/audio/pcm-media.js";
import { levelFrom } from "../lib/audio/quiets.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcm-media-"));
afterAll(() => { fs.rmSync(dir, { recursive: true }); });
it.each([1, 2])("%i channel(s)", async (channels) => {
  const file = path.join(dir, `${channels}.wav`);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=3", "-ac", String(channels), "-ar", "44100", file]);
  const media = await PcmMedia.open(["a"], () => Promise.resolve(file)), mixed = await decodeAsMixed(file);
  expect(levelFrom(await media.readChunk("a", 0, 16_000, 16_000), 16_000, 0, 1)).toBeCloseTo(levelFrom(mixed, 48_000, 1, 1), 1);
  // before its start and after its end there is nothing
  expect([...(await media.readChunk("a", 0, -4, 4))]).toEqual([0, 0, 0, 0]);
  expect(media.chunks("a")[0].duration).toBeCloseTo(3, 1);
});
