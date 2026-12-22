import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { audioCacheStats, trimAudioCache, noteCacheUse, resetCacheUseThrottle } from "../lib/audio-cache-dir";

// The GC is the only thing standing between a cache of multi-hundred-MB decodes
// and a full disk, and every rule in it is destructive — so each rule gets a test, plus the
// two "don't delete the wrong thing" guards (live working set, just-written entry).

const DAY = 86_400_000;
let dir: string;

/** Write a file of `size` bytes whose atime/mtime are `idleDays` old. */
function write(name: string, size: number, idleDays: number): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(size));
  const t = new Date(Date.now() - idleDays * DAY);
  fs.utimesSync(file, t, t);
  return file;
}

const names = (r: { victims: { file: string }[] }): string[] => r.victims.map((v) => path.basename(v.file)).sort();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "audio-cache-trim-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("trimAudioCache", () => {
  it("collects the mts/ fragment tree and removes directories it empties", () => {
    fs.mkdirSync(path.join(dir, "mts", "asset-a", "src-aac"), { recursive: true });
    fs.mkdirSync(path.join(dir, "mts", "asset-b", "src-aac"), { recursive: true });
    write("mts/asset-a/src-aac/0.mp4", 100, 30);
    write("mts/asset-a/src-aac/1.mp4", 100, 30);
    write("mts/asset-b/src-aac/0.mp4", 100, 2);
    write("mts/asset-b/src-aac/1.mp4.partial", 100, 1); // crashed fragment write
    const res = trimAudioCache({ dir, ttlDays: 21, capBytes: 0 });
    expect(names(res)).toEqual(["0.mp4", "1.mp4", "1.mp4.partial"]);
    expect(fs.existsSync(path.join(dir, "mts", "asset-a"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "mts", "asset-b", "src-aac", "0.mp4"))).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("drops entries idle past the TTL and keeps the rest", () => {
    write("peaks-old.16000.f32", 1000, 30);
    write("peaks-new.16000.f32", 1000, 2);
    const res = trimAudioCache({ dir, ttlDays: 21, capBytes: 0 });
    expect(names(res)).toEqual(["peaks-old.16000.f32"]);
    expect(fs.existsSync(path.join(dir, "peaks-new.16000.f32"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "peaks-old.16000.f32"))).toBe(false);
  });

  it("evicts coldest-first down to the size cap, across all classes", () => {
    write("a.audio", 1000, 5); // coldest
    write("peaks-b.16000.f32", 1000, 4);
    write("c.rms", 1000, 3); // warmest
    const res = trimAudioCache({ dir, ttlDays: 0, capBytes: 1500 });
    // Two must go to get under 1500; the two coldest are picked regardless of class.
    expect(names(res)).toEqual(["a.audio", "peaks-b.16000.f32"]);
    expect(res.bytesAfter).toBe(1000);
  });

  it("never evicts a file read within the live window, even over cap", () => {
    write("hot-a.audio", 1000, 0);
    write("hot-b.audio", 1000, 0);
    const res = trimAudioCache({ dir, ttlDays: 0, capBytes: 500 });
    expect(res.victims).toEqual([]);
    expect(res.capHeldByLiveSet).toBe(true);
  });

  it("sweeps stale tmp files but leaves in-flight ones", () => {
    write("tmp-123.pcm", 1000, 1); // crashed computeRMS
    write("peaks-x.16000.f32.tmp-99", 1000, 1); // crashed decodeToCachedPcm
    write("y.video.tmp", 1000, 1); // crashed streaming download
    write("tmp-999.pcm", 1000, 0); // ffmpeg writing right now
    const res = trimAudioCache({ dir, ttlDays: 0, capBytes: 0 });
    expect(names(res)).toEqual(["peaks-x.16000.f32.tmp-99", "tmp-123.pcm", "y.video.tmp"]);
    expect(fs.existsSync(path.join(dir, "tmp-999.pcm"))).toBe(true);
  });

  it("protects `keep` paths from both rules", () => {
    const kept = write("peaks-just-written.16000.f32", 1000, 40); // ancient by atime, but ours
    write("other.audio", 1000, 40);
    const res = trimAudioCache({ dir, ttlDays: 21, capBytes: 100, keep: [kept] });
    expect(names(res)).toEqual(["other.audio"]);
    expect(fs.existsSync(kept)).toBe(true);
  });

  it("leaves a file in a subdirectory alone while it is in use", () => {
    fs.mkdirSync(path.join(dir, "manifests"));
    fs.writeFileSync(path.join(dir, "manifests", "p1.json"), "{}");
    const res = trimAudioCache({ dir, ttlDays: 1, capBytes: 1 });
    expect(res.victims).toEqual([]);
    expect(fs.existsSync(path.join(dir, "manifests", "p1.json"))).toBe(true);
  });

  it("dryRun reports victims without unlinking", () => {
    write("old.audio", 1000, 30);
    const res = trimAudioCache({ dir, ttlDays: 21, capBytes: 0, dryRun: true });
    expect(names(res)).toEqual(["old.audio"]);
    expect(res.bytesFreed).toBe(1000);
    expect(fs.existsSync(path.join(dir, "old.audio"))).toBe(true);
  });

  it("is a no-op on a cache directory that does not exist", () => {
    const res = trimAudioCache({ dir: path.join(dir, "nope") });
    expect(res).toMatchObject({ scanned: 0, bytesFreed: 0, victims: [] });
  });
});

// The TTL is only as good as its last-used signal, and on this filesystem reads do NOT
// provide one (measured: an 823 MB file untouched for 5 days, read, atime unmoved 110 s
// later). Hence noteCacheUse — and hence a test that pins the filesystem's behaviour, so
// the day it changes we find out here rather than by losing a working set.
describe("last-used stamping", () => {
  beforeEach(() => resetCacheUseThrottle());

  it("reading a file does not move its atime (the reason noteCacheUse exists)", () => {
    const f = write("evidence.f32", 4096, 30);
    const before = fs.statSync(f).atimeMs;
    const fd = fs.openSync(f, "r");
    try {
      fs.readSync(fd, Buffer.alloc(64), 0, 64, 0);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.statSync(f).atimeMs).toBe(before);
  });

  it("noteCacheUse refreshes atime and preserves mtime", () => {
    const f = write("used.f32", 4096, 30);
    const mtimeBefore = fs.statSync(f).mtimeMs;
    noteCacheUse(f);
    const st = fs.statSync(f);
    expect((Date.now() - st.atimeMs) / DAY).toBeLessThan(1);
    expect(st.mtimeMs).toBe(mtimeBefore);
  });

  it("a stamped entry survives a TTL that would otherwise evict it", () => {
    const hot = write("hot.f32", 1000, 40);
    const cold = write("cold.f32", 1000, 40);
    noteCacheUse(hot); // one read during the session
    const res = trimAudioCache({ dir, ttlDays: 21, capBytes: 0 });
    expect(names(res)).toEqual(["cold.f32"]);
    expect(fs.existsSync(hot)).toBe(true);
    expect(fs.existsSync(cold)).toBe(false);
  });

  it("throttles to one stamp per file per hour", () => {
    const f = write("throttled.f32", 1000, 30);
    noteCacheUse(f);
    const first = fs.statSync(f).atimeMs;
    fs.utimesSync(f, new Date(Date.now() - 5 * DAY), fs.statSync(f).mtime); // pretend something aged it
    noteCacheUse(f); // within the hour → skipped
    expect(fs.statSync(f).atimeMs).toBeLessThan(first);
  });

  it("ignores paths that no longer exist", () => {
    expect(() => noteCacheUse(path.join(dir, "evicted-mid-session.f32"))).not.toThrow();
  });
});

describe("audioCacheStats (the table `prune-audio` prints)", () => {
  it("counts what the trim counts: the mts/ fragments, and a crashed fragment as a crashed write", () => {
    fs.mkdirSync(path.join(dir, "mts", "asset-a", "src-aac"), { recursive: true });
    write("mts/asset-a/src-aac/0.mp4", 300, 3);
    write("mts/asset-a/src-aac/1.mp4.partial", 50, 1);
    write("a.audio", 100, 2);
    const stats = audioCacheStats(dir)!;
    expect(stats.bytes).toBe(trimAudioCache({ dir, dryRun: true }).bytesBefore);
    expect(stats.classes.map(({ name, files, bytes }) => ({ name, files, bytes }))).toEqual([
      { name: "proxy fragments (mts/)", files: 1, bytes: 300 },
      { name: "audio downloads", files: 1, bytes: 100 },
      { name: "tmp (crashed writes)", files: 1, bytes: 50 },
    ]);
  });

  it("is null for a cache that does not exist", () => {
    expect(audioCacheStats(path.join(dir, "nope"))).toBeNull();
  });
});
