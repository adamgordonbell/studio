/**
 * `stack bg=blur` needs a foreground mask per recorded video. The masks are generated per VIDEO
 * declaration (not for host.mp4 by name, and not for a deck), land under the out dir as
 * foreground[-<name>].webm, and the compiler picks them up into masks[name] for the planner.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { autoForegroundMasks, foregroundFilename, pendingForegroundMasks } from "../src/pipeline";

function project() {
  const projectDir = mkdtempSync(path.join(tmpdir(), "fg-masks-"));
  const outDir = path.join(projectDir, "out");
  mkdirSync(outDir);
  return { projectDir, outDir };
}

describe("foreground masks per VIDEO", () => {
  it("names the mask after the video, the unnamed default keeping the legacy name", () => {
    expect(foregroundFilename("default")).toBe("foreground.webm");
    expect(foregroundFilename("head")).toBe("foreground-head.webm");
  });

  it("wants a mask for each recorded video without one, never for a deck or a declared mask", () => {
    const { outDir } = project();
    const videos = [
      { name: "head", src: "head.mp4" },
      { name: "main", src: "../slides/slides.md" },
      { name: "wide", src: "wide.mp4", mask: "resources/wide-mask.webm" },
      { name: null, src: "host.mp4" },
    ];
    expect(pendingForegroundMasks(videos, outDir, "> [1]: stack shots bg=blur")).toEqual([
      { name: "head", src: "head.mp4", target: path.join(outDir, "foreground-head.webm") },
      { name: "default", src: "host.mp4", target: path.join(outDir, "foreground.webm") },
    ]);
  });

  it("skips videos whose mask is already generated, and everything when the script has no bg=blur", () => {
    const { outDir } = project();
    writeFileSync(path.join(outDir, "foreground-head.webm"), "");
    const videos = [
      { name: "head", src: "head.mp4" },
      { name: "b", src: "b.mp4" },
    ];
    expect(pendingForegroundMasks(videos, outDir, "bg=blur").map((m) => m.name)).toEqual(["b"]);
    expect(pendingForegroundMasks(videos, outDir, "> [1]: stack shots")).toEqual([]);
  });

  it("the compiler picks generated masks up per video name, for the planner's masks[name]", () => {
    const { projectDir, outDir } = project();
    writeFileSync(path.join(outDir, "foreground-head.webm"), "");
    writeFileSync(path.join(outDir, "foreground.webm"), "");
    const videos = [
      { name: "head", src: "head.mp4" },
      { name: "main", src: "../slides/slides.md" },
      { name: "wide", src: "wide.mp4", mask: "resources/wide-mask.webm" },
      { name: "b", src: "b.mp4" },
    ];
    expect(autoForegroundMasks(videos, projectDir, outDir)).toEqual({
      head: { type: "video", src: path.join("out", "foreground-head.webm") },
    });
    expect(autoForegroundMasks([{ name: null, src: "host.mp4" }], projectDir, outDir)).toEqual({
      default: { type: "video", src: path.join("out", "foreground.webm") },
    });
  });
});
