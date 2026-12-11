// Which recordings get a proxy (src/compiler/proxies.ts): one over 1080 on its short edge, or with keyframes more
// than 10 s apart. Anything else is read directly everywhere. The proxy is the whole recording, every frame at its
// own time.

import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureProxies } from "../src/compiler/proxies";

function makeClip(file: string, size: string, seconds: number, gop: number): void {
  execFileSync("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=30:d=${seconds}`],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0"],
    file,
  ]);
}

const probe = (file: string, entries: string) =>
  execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", entries, "-of", "csv=p=0", file], {
    encoding: "utf-8",
  }).trim();

describe("the proxy rule", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "proxy-rule-"));
    makeClip(path.join(dir, "close.mp4"), "320x180", 30, 60); // a keyframe every 2 s
    makeClip(path.join(dir, "sparse.mp4"), "320x180", 30, 600); // every 20 s
    makeClip(path.join(dir, "big.mp4"), "2560x1440", 2, 60); // short edge over 1080
  }, 60_000);

  it("a small recording with close keyframes gets none; a sparse one a same-size copy; a big one 1080", () => {
    const out = path.join(dir, "out");
    const map = ensureProxies(["close.mp4", "sparse.mp4", "big.mp4"], dir, out, { build: true });
    expect(Object.keys(map).sort()).toEqual(["big.mp4", "sparse.mp4"]);
    const at = (rel: string) => path.join(dir, rel.replace(/^.*?out\//, "out/"));
    expect(probe(at(map["sparse.mp4"]), "stream=width,height")).toBe("320,180");
    expect(probe(at(map["big.mp4"]), "stream=width,height")).toBe("1920,1080");
    // the same frames at the same times as the recording
    expect(probe(at(map["sparse.mp4"]), "stream=nb_frames")).toBe(
      probe(path.join(dir, "sparse.mp4"), "stream=nb_frames"),
    );
    // only reported once built: a deleted proxy is simply not in the map
    expect(Object.keys(ensureProxies(["close.mp4", "sparse.mp4"], dir, out))).toEqual(["sparse.mp4"]);
  }, 120_000);
});
