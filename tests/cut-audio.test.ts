/**
 * A cut recording's sound is one file: the kept ranges joined, exact to the sample. Checked on a recording whose
 * sound is different at every sample (a chirp under noise, AAC in an mp4 as a camera writes it): the file is
 * exactly as long as the keeps, and each keep's sound is the recording's own from that keep's start.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureCutAudio } from "../src/compiler/proxies";
import { cutAudioEntries } from "../src/pipeline";
import { EditMap } from "../src/compiler/edit-map";
import type { Composition } from "../src/types/composition";

const RATE = 48_000;
const FADE = 240; // the 5 ms fade at each end of a keep

function pcm(file: string): Int16Array {
  const raw = execFileSync(
    "ffmpeg",
    ["-v", "error", "-copyts", "-i", file, "-vn", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"],
    { maxBuffer: 1 << 28 },
  );
  return new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
}

describe("cut audio", () => {
  let dir: string;
  const keeps = [
    { startMs: 1_010, endMs: 2_277 },
    { startMs: 6_490, endMs: 7_123 },
    { startMs: 3_313, endMs: 4_120 }, // out of order: the cut's order, not the recording's
    { startMs: 8_877, endMs: 9_440 },
  ];
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cut-audio-"));
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30000/1001:d=10"],
      ...["-f", "lavfi", "-i", "aevalsrc='0.4*sin(2*PI*(200+150*t)*t)+0.1*(random(0)-0.5)':s=48000:d=10"],
      ...["-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-b:a", "192k", path.join(dir, "take.mp4")],
    ]);
  }, 60_000);

  it("is the keeps joined, to the sample, and cached by the take and the cut", () => {
    const rel = ensureCutAudio("take.mp4", keeps, dir, path.join(dir, "out"))!;
    const file = path.join(dir, rel.replace(/^.*?out\//, "out/"));
    const cut = pcm(file);
    const want = keeps.reduce((n, k) => n + ((k.endMs - k.startMs) * RATE) / 1000, 0);
    expect(cut.length).toBe(want);

    const take = pcm(path.join(dir, "take.mp4"));
    let at = 0;
    for (const k of keeps) {
      const from = (k.startMs * RATE) / 1000;
      const len = ((k.endMs - k.startMs) * RATE) / 1000;
      let worst = 0;
      for (let i = FADE; i < len - FADE; i++) worst = Math.max(worst, Math.abs(cut[at + i] - take[from + i]));
      expect(worst).toBeLessThanOrEqual(1); // the same samples (one step of 16-bit rounding)
      // one sample off would not be: the chirp moves on every sample
      let shifted = 0;
      for (let i = FADE; i < len - FADE; i++) shifted = Math.max(shifted, Math.abs(cut[at + i] - take[from + i + 1]));
      expect(shifted).toBeGreaterThan(100);
      at += len;
    }

    expect(ensureCutAudio("take.mp4", keeps, dir, path.join(dir, "out"))).toBe(rel); // cache hit: same name
    expect(ensureCutAudio("take.mp4", keeps.slice(1), dir, path.join(dir, "out"))).not.toBe(rel); // a new cut
  }, 60_000);

  it("a recording with no sound: nothing built, and its audio entry goes", () => {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=10"],
      ...["-c:v", "libx264", "-preset", "veryfast", path.join(dir, "silent.mp4")],
    ]);
    const out = path.join(dir, "out-silent");
    expect(ensureCutAudio("silent.mp4", keeps, dir, out)).toBeNull();
    expect(existsSync(path.join(out, "audio")) ? readdirSync(path.join(out, "audio")) : []).toEqual([]);
    const comp = {
      durationMs: 3_270,
      layers: [
        {
          name: "audio",
          zIndex: -1,
          entries: [
            { startMs: 0, endMs: 3_270, component: "audio", props: { src: "silent.mp4" } },
            { startMs: 500, endMs: 1_500, component: "audio", props: { src: "sfx/whoosh.mp3" } },
          ],
        },
      ],
    } as unknown as Composition;
    const edit = new EditMap(keeps.map((k) => ({ sourceStartMs: k.startMs, sourceEndMs: k.endMs })));
    const res = cutAudioEntries(comp, { host: edit }, { host: "silent.mp4" }, (src, m) =>
      ensureCutAudio(
        src,
        m.keeps.map((k) => ({ startMs: k.sourceStartMs, endMs: k.sourceEndMs })),
        dir,
        out,
      ),
    );
    expect(res.layers[0].entries.map((e) => (e.props as { src: string }).src)).toEqual(["sfx/whoosh.mp3"]);
  }, 60_000);
});
