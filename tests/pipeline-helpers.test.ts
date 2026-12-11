import { describe, it, expect } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveStackFolders, validateAssets, MissingAssetsError } from "../src/pipeline";
import type { Timeline, FlatAction } from "../src/types/timeline";

function makeTimeline(overrides: Partial<Timeline> = {}): Timeline {
  return {
    durationMs: 10000,
    videos: { default: "video.mp4" },
    tokens: [],
    actions: [],
    phraseBreakMs: [],
    ...overrides,
  };
}

function makeTmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), "pipeline-test-"));
}

describe("resolveStackFolders", () => {
  it("populates images for stack actions pointing to a directory", () => {
    const dir = makeTmpDir();
    const stackDir = path.join(dir, "slides");
    mkdirSync(stackDir);
    writeFileSync(path.join(stackDir, "01.png"), "");
    writeFileSync(path.join(stackDir, "02.jpg"), "");
    writeFileSync(path.join(stackDir, "readme.txt"), ""); // non-image, should be excluded

    const action: FlatAction = { verb: "stack", src: "slides", startMs: 0, endMs: 5000 };
    const timeline = makeTimeline({ actions: [action] });

    resolveStackFolders(timeline, dir);

    expect(action.images).toEqual(["slides/01.png", "slides/02.jpg"]);
  });

  it("sorts image files alphabetically", () => {
    const dir = makeTmpDir();
    const stackDir = path.join(dir, "imgs");
    mkdirSync(stackDir);
    writeFileSync(path.join(stackDir, "c.png"), "");
    writeFileSync(path.join(stackDir, "a.png"), "");
    writeFileSync(path.join(stackDir, "b.png"), "");

    const action: FlatAction = { verb: "stack", src: "imgs", startMs: 0 };
    const timeline = makeTimeline({ actions: [action] });

    resolveStackFolders(timeline, dir);

    expect(action.images).toEqual(["imgs/a.png", "imgs/b.png", "imgs/c.png"]);
  });

  it("filters by image extensions (png, jpg, jpeg, webp)", () => {
    const dir = makeTmpDir();
    const stackDir = path.join(dir, "mixed");
    mkdirSync(stackDir);
    writeFileSync(path.join(stackDir, "a.png"), "");
    writeFileSync(path.join(stackDir, "b.jpeg"), "");
    writeFileSync(path.join(stackDir, "c.webp"), "");
    writeFileSync(path.join(stackDir, "d.gif"), "");
    writeFileSync(path.join(stackDir, "e.svg"), "");

    const action: FlatAction = { verb: "stack", src: "mixed", startMs: 0 };
    const timeline = makeTimeline({ actions: [action] });

    resolveStackFolders(timeline, dir);

    expect(action.images).toEqual(["mixed/a.png", "mixed/b.jpeg", "mixed/c.webp"]);
  });

  it("skips non-stack actions", () => {
    const dir = makeTmpDir();
    const action: FlatAction = { verb: "shot", src: "video.mp4", startMs: 0 };
    const timeline = makeTimeline({ actions: [action] });

    resolveStackFolders(timeline, dir);

    expect(action.images).toBeUndefined();
  });

  it("skips stack actions without src", () => {
    const dir = makeTmpDir();
    const action: FlatAction = { verb: "stack", startMs: 0 };
    const timeline = makeTimeline({ actions: [action] });

    resolveStackFolders(timeline, dir);

    expect(action.images).toBeUndefined();
  });

  it("skips when directory does not exist", () => {
    const dir = makeTmpDir();
    const action: FlatAction = { verb: "stack", src: "nonexistent", startMs: 0 };
    const timeline = makeTimeline({ actions: [action] });

    resolveStackFolders(timeline, dir);

    expect(action.images).toBeUndefined();
  });
});

describe("validateAssets", () => {
  it("passes when all referenced assets exist", () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "video.mp4"), "");

    const timeline = makeTimeline({ videos: { default: "video.mp4" } });

    expect(() => {
      validateAssets(timeline, dir);
    }).not.toThrow();
  });

  it("throws MissingAssetsError when a video asset is missing", () => {
    const dir = makeTmpDir();

    const timeline = makeTimeline({ videos: { default: "video.mp4" } });

    expect(() => {
      validateAssets(timeline, dir);
    }).toThrow(MissingAssetsError);
    try {
      validateAssets(timeline, dir);
    } catch (err) {
      expect(err).toBeInstanceOf(MissingAssetsError);
      expect((err as MissingAssetsError).missing).toEqual(["video.mp4"]);
    }
  });

  it("collects assets from actions with src", () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "video.mp4"), "");
    writeFileSync(path.join(dir, "overlay.png"), "");

    const timeline = makeTimeline({
      videos: { default: "video.mp4" },
      actions: [{ verb: "overlay", src: "overlay.png", startMs: 0, endMs: 5000 }],
    });

    expect(() => {
      validateAssets(timeline, dir);
    }).not.toThrow();
  });

  it("throws for missing mask path", () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "video.mp4"), "");

    const timeline = makeTimeline({
      videos: { default: "video.mp4" },
      mask: "mask.webm",
    });

    expect(() => {
      validateAssets(timeline, dir);
    }).toThrow(MissingAssetsError);
  });

  it("deduplicates paths via Set", () => {
    const dir = makeTmpDir();
    writeFileSync(path.join(dir, "video.mp4"), "");

    // Same src referenced in both videos and actions
    const timeline = makeTimeline({
      videos: { default: "video.mp4" },
      actions: [
        { verb: "shot", src: "video.mp4", startMs: 0 },
        { verb: "shot", src: "video.mp4", startMs: 5000 },
      ],
    });

    expect(() => {
      validateAssets(timeline, dir);
    }).not.toThrow();
  });

  it("reports all missing assets at once", () => {
    const dir = makeTmpDir();

    const timeline = makeTimeline({
      videos: { default: "video.mp4" },
      mask: "mask.webm",
      actions: [{ verb: "overlay", src: "overlay.png", startMs: 0 }],
    });

    try {
      validateAssets(timeline, dir);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(MissingAssetsError);
      const missing = (err as MissingAssetsError).missing;
      expect(missing).toContain("video.mp4");
      expect(missing).toContain("mask.webm");
      expect(missing).toContain("overlay.png");
    }
  });
});
