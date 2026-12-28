/**
 * decode-rms.ts — how loud a recording is: the one place its sound is decoded for that. The caches of the
 * answer are audio-energy.ts's.
 */
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AUDIO_CACHE_DIR } from "../audio-cache-dir.js";

export const HIGH_RES_HZ = 100;          // 10ms windows

/**
 * Decode audio to raw PCM via ffmpeg and compute RMS per 10ms window (100hz).
 * Writes to a temp file to avoid ENOBUFS on large audio files.
 */
export function computeRMS(audioPath: string): Float64Array {
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
  // Not the process id: the threads of one process share it. `tmp-` is how the cache knows a decode that crashed.
  const tmpPcm = path.join(AUDIO_CACHE_DIR, `tmp-${randomUUID()}.pcm`);
  try {
    execSync(
      `ffmpeg -y -i ${JSON.stringify(audioPath)} -ac 1 -f f32le -ar 44100 ${JSON.stringify(tmpPcm)} 2>/dev/null`,
    );
    return rmsOfPcm(tmpPcm);
  } finally {
    fs.rmSync(tmpPcm, { force: true });
  }
}

/** RMS per 10ms window of a file of f32 samples, mono, 44.1 kHz. */
function rmsOfPcm(tmpPcm: string): Float64Array {
  // Read the decoded samples a window-aligned block at a time: the whole file in one buffer
  // hits Node's 2 GB limit at about 3.3 hours of audio.
  const sampleRate = 44100;
  const windowSize = Math.floor(sampleRate / HIGH_RES_HZ); // 441 samples per 10ms window
  const totalSamples = Math.floor(fs.statSync(tmpPcm).size / 4);
  const rms = new Float64Array(Math.ceil(totalSamples / windowSize));
  const block = Buffer.alloc(windowSize * 4 * 4096);
  const fd = fs.openSync(tmpPcm, "r");
  try {
    let w = 0;
    for (let done = 0; done < totalSamples; ) {
      const want = Math.min(block.length, (totalSamples - done) * 4);
      let got = 0;
      while (got < want) {
        const n = fs.readSync(fd, block, got, want - got, done * 4 + got);
        if (n <= 0) break;
        got += n;
      }
      const n = Math.floor(got / 4);
      if (n === 0) break;
      const samples = new Float32Array(block.buffer, block.byteOffset, n);
      for (let start = 0; start < n; start += windowSize) {
        const end = Math.min(start + windowSize, n);
        let sumSq = 0;
        for (let k = start; k < end; k++) sumSq += samples[k] * samples[k];
        rms[w++] = Math.sqrt(sumSq / (end - start));
      }
      done += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return rms;
}
