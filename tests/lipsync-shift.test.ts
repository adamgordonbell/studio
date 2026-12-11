import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureCutAudio } from "../src/compiler/proxies";
import { EditMap } from "../src/compiler/edit-map";
import { bakeShift, driftMs, formatReading, pictureShiftMs, writeSyncSidecar } from "../src/tools/lipsync";

// The lip-sync shift, checked without lips: a clip with a white frame once a second and a click at the same
// instant. Whatever the render's piece arithmetic or a baked copy does to the picture against the sound
// shows as the distance between each flash and its click, to a fraction of a ms. (The measurement itself is
// checked against real footage: a separate av-sync study.)

const FPS = 30000 / 1001;
const FRAMES = 600;

function makeClip(file: string, lateFrames: number): void {
  const times = Array.from({ length: FRAMES / 30 }, (_, k) => (15 + 30 * k) / FPS);
  const clicks = times.map((t) => `between(t\\,${t.toFixed(6)}\\,${(t + 0.002).toFixed(6)})`).join("+");
  const dur = (FRAMES / FPS).toFixed(4);
  execFileSync("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i"],
    `color=black:s=320x180:r=30000/1001:d=${dur},geq=lum='if(eq(mod(N\\,30)\\,15)\\,255\\,16)':cb=128:cr=128` +
      (lateFrames ? `,tpad=start=${lateFrames}` : ""),
    ...["-f", "lavfi", "-i", `aevalsrc='0.8*(${clicks})*sin(2*PI*3000*t)':s=48000:d=${dur}`],
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", file],
  ]);
}

/** Flash time minus its click's time, ms, for every flash in the file. */
function flashMinusClick(file: string): number[] {
  const clicks = clickTimes(file);
  return flashTimes(file).map((f) => 1000 * (f - nearest(clicks, f)));
}

const nearest = (xs: number[], t: number) => xs.reduce((a, c) => (Math.abs(c - t) < Math.abs(a - t) ? c : a));

/** Each flash's time in the file, s. */
function flashTimes(file: string): number[] {
  const probe = execFileSync(
    "ffprobe",
    ["-v", "error", "-f", "lavfi", "-i", `movie=${file},signalstats`, "-show_entries"].concat([
      "frame=pts_time:frame_tags=lavfi.signalstats.YAVG",
      "-of",
      "json",
    ]),
    { encoding: "utf-8", maxBuffer: 1 << 26 },
  );
  const frames = (JSON.parse(probe) as { frames: { pts_time: string; tags: Record<string, string> }[] }).frames;
  return frames.filter((f) => +f.tags["lavfi.signalstats.YAVG"] > 128).map((f) => +f.pts_time);
}

/** Each click's time in the file, s. */
function clickTimes(file: string): number[] {
  const raw = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "48000", "-af", "aresample=async=1:first_pts=0"].concat([
      "-f",
      "s16le",
      "-",
    ]),
    { maxBuffer: 1 << 28 },
  );
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
  const clicks: number[] = [];
  let last = -1e9;
  for (let i = 0; i < pcm.length; i++) {
    if (Math.abs(pcm[i]) > 8000) {
      if (i - last > 4800) clicks.push(i / 48000);
      last = i;
    }
  }
  return clicks;
}

describe("lipsync: the picture shift", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lipsync-shift-"));
    makeClip(path.join(dir, "sync.mp4"), 0);
    makeClip(path.join(dir, "late.mp4"), 3); // the picture 100.1 ms late, as a capture card makes it
    // twelve keeps: a part-frame remainder per cut must not add up
    const keeps = [1010, 2277, 3313, 4120, 5001, 6490, 7123, 8877, 9440, 11001, 11950, 13402, 14011, 15333];
    writeFileSync(
      path.join(dir, "cut.edits.msm"),
      keeps
        .slice(0, -1)
        .map((s, i) => `${s}-${Math.min(keeps[i + 1] - 300, s + 1100)}`)
        .join("\n") + "\n",
    );
  }, 60_000);

  const all = (ds: number[], want: number, tol: number) => {
    expect(ds.length).toBeGreaterThan(5);
    for (const d of ds) expect(Math.abs(d - want)).toBeLessThan(tol);
  };

  it("the clips are what they say", () => {
    all(flashMinusClick(path.join(dir, "sync.mp4")), 0, 1);
    all(flashMinusClick(path.join(dir, "late.mp4")), 100.1, 1);
  });

  // The render's way: the picture is the recording (or its proxy, the same timing) with nothing baked in, the
  // sound is the pre-cut file, and each keep's picture starts the shift later in the recording
  // (applyPictureShifts), on the part of a frame the renderer hands its tag (exactSrcFrame). Here the pieces are
  // placed by that arithmetic, not by Remotion: a flash shown at the cut's time t is the recording's frame at keep
  // start + shift + (t − the keep's start in the cut).
  it("at render: the picture's pieces start the shift later in the recording, the sound is the cut as it was", () => {
    const out = path.join(dir, "out");
    const keeps = EditMap.parseEditsFile(
      "# edits: keeps\n" + readFileSync(path.join(dir, "cut.edits.msm"), "utf-8"),
    ).keeps;
    const at = (rel: string) => path.join(dir, rel.replace(/^.*?out\//, "out/"));
    const sound = at(
      ensureCutAudio(
        "late.mp4",
        keeps.map((k) => ({ startMs: k.sourceStartMs, endMs: k.sourceEndMs })),
        dir,
        out,
      ),
    );
    const flashes = flashTimes(path.join(dir, "late.mp4"));
    const clicks = clickTimes(sound);
    const offsets = (shiftMs: number) =>
      keeps.flatMap((k) => {
        const from = (k.sourceStartMs + shiftMs) / 1000;
        const len = (k.sourceEndMs - k.sourceStartMs) / 1000;
        return flashes
          .filter((f) => f >= from && f < from + len)
          .map((f) => k.compositionStartMs / 1000 + (f - from))
          .map((t) => 1000 * (t - nearest(clicks, t)));
      });
    all(offsets(100), 0.1, 1.5);
    all(offsets(0), 100.1, 1.5); // the shift ignored: the picture as late as it was recorded
  }, 120_000);

  it("--bake moves the sound to meet the picture and copies the picture", () => {
    const out = path.join(dir, "baked.mp4");
    bakeShift(path.join(dir, "late.mp4"), 100, out);
    all(flashMinusClick(out), 0.1, 1);
    bakeShift(path.join(dir, "sync.mp4"), -109, out);
    all(flashMinusClick(out), 109, 1);
  }, 60_000);

  it("the sidecar is applied only to the file it was measured on, and only when it is worth it", () => {
    const video = path.join(dir, "late.mp4");
    writeSyncSidecar(video, { ok: true, offsetMs: 100.4, events: 40 });
    expect(pictureShiftMs(video)).toBe(100);
    writeSyncSidecar(video, { ok: true, offsetMs: 9, events: 40 });
    expect(pictureShiftMs(video)).toBe(0); // inside the measurement's own zero
    writeSyncSidecar(video, { ok: false, reason: "no face found" });
    expect(pictureShiftMs(video)).toBe(0);
    // another file's sidecar under this name: not applied
    writeSyncSidecar(video, { ok: true, offsetMs: 100, events: 40 });
    execFileSync("cp", [path.join(dir, "sync.mp4"), video]);
    expect(pictureShiftMs(video)).toBe(0);
  }, 60_000);

  it("reports a take whose offset moves", () => {
    const q = (o: number[]) => o.map((offsetMs, i) => ({ fromS: i * 60, toS: i * 60 + 60, events: 12, offsetMs }));
    expect(driftMs({ ok: true, offsetMs: 98, quarters: q([97, 99, 100, 96]) })).toBeNull();
    expect(driftMs({ ok: true, offsetMs: 70, quarters: q([50, 60, 80, 95]) })).toBe(45);
    expect(formatReading("a.mp4", { ok: true, offsetMs: -88.2, semMs: 2, events: 101 })).toContain("88 ms early");
    expect(formatReading("a.mp4", { ok: true, offsetMs: 4, semMs: 2, events: 50 })).toContain("in sync");
  });
});
