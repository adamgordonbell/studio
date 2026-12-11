import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { videoHash } from "../src/lib/cache";
import {
  keepFacesSidecar,
  lineJson,
  restoreFacesSidecar,
  sidecarPath,
  syncWordsSidecar,
  writeCompositionLock,
} from "../src/sidecars";

const WORDS = [
  { text: "Hello", startMs: 0, endMs: 400, timestampMs: 0, confidence: 1 },
  { text: " world", startMs: 420, endMs: 900, timestampMs: 420, confidence: 1 },
];

/** A new-layout project with a stand-in video, and an empty cache folder. */
function setup(video = "media/host.mp4") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-sidecars-"));
  fs.writeFileSync(path.join(root, "studio.yaml"), "name: t\n");
  fs.writeFileSync(path.join(root, "demo.md"), "");
  const v = path.join(root, video);
  fs.mkdirSync(path.dirname(v), { recursive: true });
  fs.writeFileSync(v, "pretend video bytes");
  const out = path.join(root, "cache");
  fs.mkdirSync(out);
  return { root, v, out, hash: videoHash(v) };
}
const read = (f: string) => JSON.parse(fs.readFileSync(f, "utf-8"));

describe("sidecars", () => {
  it("names a video's sidecars after it, only inside a new-layout project", () => {
    const { v } = setup("media/wide/host.mp4");
    expect(sidecarPath(v, "words")).toBe(path.join(path.dirname(v), "host.words.json"));
    const loose = fs.mkdtempSync(path.join(os.tmpdir(), "studio-old-"));
    expect(sidecarPath(path.join(loose, "host.mp4"), "words")).toBeNull();
  });

  it("records a fresh cache transcript beside the video, then restores it into an empty cache", () => {
    const { v, out, hash } = setup();
    fs.writeFileSync(path.join(out, "source-transcript.json"), JSON.stringify(WORDS));
    fs.writeFileSync(path.join(out, "source-transcript.videohash"), hash);
    syncWordsSidecar(v, out);
    const side = read(sidecarPath(v, "words")!);
    expect(side).toEqual({ video: "host.mp4", hash, data: WORDS });

    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cache-"));
    syncWordsSidecar(v, fresh);
    expect(read(path.join(fresh, "source-transcript.json"))).toEqual(WORDS);
    expect(fs.readFileSync(path.join(fresh, "source-transcript.videohash"), "utf-8")).toBe(hash);
  });

  it("a transcript of the second recording (the camera, under a carrier main) goes beside that one", () => {
    const { root, v: main, out } = setup("media/full/main.mp4");
    const head = path.join(root, "media/full/head.mp4");
    fs.writeFileSync(head, "camera bytes");
    const headHash = videoHash(head);
    fs.writeFileSync(path.join(out, "source-transcript.json"), JSON.stringify(WORDS));
    fs.writeFileSync(path.join(out, "source-transcript.videohash"), headHash);
    syncWordsSidecar([main, head], out);
    expect(fs.existsSync(sidecarPath(main, "words")!)).toBe(false);
    expect(read(sidecarPath(head, "words")!)).toEqual({ video: "head.mp4", hash: headHash, data: WORDS });

    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cache-"));
    syncWordsSidecar([main, head], fresh);
    expect(read(path.join(fresh, "source-transcript.json"))).toEqual(WORDS);
    expect(fs.readFileSync(path.join(fresh, "source-transcript.videohash"), "utf-8")).toBe(headHash);
  });

  it("the sidecar wins over a different cache transcript for the same video", () => {
    const { v, out, hash } = setup();
    fs.writeFileSync(sidecarPath(v, "words")!, JSON.stringify({ video: "host.mp4", hash, data: WORDS }));
    fs.writeFileSync(path.join(out, "source-transcript.json"), JSON.stringify([WORDS[0]]));
    fs.writeFileSync(path.join(out, "source-transcript.videohash"), hash);
    syncWordsSidecar(v, out);
    expect(read(path.join(out, "source-transcript.json"))).toEqual(WORDS);
  });

  it("a sidecar for another version of the video is never restored", () => {
    const { v, out } = setup();
    fs.writeFileSync(sidecarPath(v, "words")!, JSON.stringify({ video: "host.mp4", hash: "stale", data: WORDS }));
    syncWordsSidecar(v, out);
    expect(fs.existsSync(path.join(out, "source-transcript.json"))).toBe(false);
  });

  it("faces: kept beside the video, and restored only for the same key", () => {
    const { v, out } = setup();
    const fb = path.join(out, "face-bounds.json");
    const bounds = { sampleIntervalMs: 200, samples: [{ timeMs: 0, faces: [] }] };
    fs.writeFileSync(fb, JSON.stringify(bounds));
    keepFacesSidecar(v, "pic-1", fb);
    fs.rmSync(fb);
    expect(restoreFacesSidecar(v, "pic-2", fb, fb + ".hash")).toBe(false);
    expect(restoreFacesSidecar(v, "pic-1", fb, fb + ".hash")).toBe(true);
    expect(read(fb)).toEqual(bounds);
  });

  it("writes lock/<script>.composition.json for a new-layout project only", () => {
    const { root } = setup();
    writeCompositionLock(root, { durationMs: 1000, layers: [] });
    expect(read(path.join(root, "lock", "demo.composition.json"))).toEqual({ durationMs: 1000, layers: [] });
    const old = fs.mkdtempSync(path.join(os.tmpdir(), "studio-old-"));
    writeCompositionLock(old, { durationMs: 1 });
    expect(fs.existsSync(path.join(old, "lock"))).toBe(false);
  });

  it("lineJson puts each array element on its own line", () => {
    expect(lineJson({ a: 1, w: [{ x: 1 }, { x: 2 }] })).toBe(
      '{\n  "a": 1,\n  "w": [\n    {"x":1},\n    {"x":2}\n  ]\n}',
    );
  });
});
