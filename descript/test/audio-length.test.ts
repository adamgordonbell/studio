/** The length of an audio file, as replace-media compares it (lib/audio/audio-length.ts). Runs ffprobe. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { probeAudioLength } from "../lib/audio/audio-length.js";
import { encodeWav16 } from "../lib/audio/wav-peaks.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audio-length-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const haveFfprobe = (() => {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

it.runIf(haveFfprobe)("measures a file whatever a shell would make of its name [needs ffprobe]", () => {
  const file = path.join(dir, 'take $HOME `id` "2".wav');
  fs.writeFileSync(file, encodeWav16(new Float32Array(4800), 48000));
  expect(probeAudioLength(file)).toMatchObject({ path: file, sampleRate: 48000, sampleCount: 4800, bitDepth: 16, channels: 1 });
});
