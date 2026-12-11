import { describe, it, expect } from "vitest";
import { outputScale } from "../src/pipeline";
import { remotionRenderCommand } from "../src/render/remotion";

describe("OUTPUT → render scale", () => {
  it("names and WxH against a 1920 layout", () => {
    expect(outputScale(undefined, 1920)).toBe(1);
    expect(outputScale("4k", 1920)).toBe(2);
    expect(outputScale("4K", 1920)).toBe(2);
    expect(outputScale("1080p", 1920)).toBe(1);
    expect(outputScale("720p", 1920)).toBeCloseTo(2 / 3);
    expect(outputScale("3840x2160", 1920)).toBe(2);
  });

  it("an unknown size is an error, not a guess", () => {
    expect(() => outputScale("huge", 1920)).toThrow("OUTPUT huge: expected 4k, 1440p, 1080p, 720p or WxH");
  });
});

describe("remotionRenderCommand scale", () => {
  const o = { output: "out.mp4", propsPath: "c.json", publicDir: "." };
  it("no --scale at 1, --scale=2 for 4k, --fast halves it", () => {
    expect(remotionRenderCommand(o)).not.toContain("--scale");
    expect(remotionRenderCommand(o, 2)).toContain("--scale=2");
    expect(remotionRenderCommand({ ...o, fast: true }, 2)).not.toContain("--scale");
    expect(remotionRenderCommand({ ...o, fast: true })).toContain("--scale=0.5");
  });
});
