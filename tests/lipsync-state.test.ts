import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lipsyncState } from "../src/tools/lipsync";

describe("lipsyncState", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lipsync-state-"));
  it("skips a video with no face positions (a screen capture)", () => {
    writeFileSync(path.join(dir, "clip.mp4"), "");
    expect(lipsyncState(path.join(dir, "clip.mp4"))).toBeNull();
  });
  it("calls a camera with no sync sidecar unmeasured", () => {
    writeFileSync(path.join(dir, "head.mp4"), "");
    writeFileSync(path.join(dir, "head.faces.json"), "{}");
    expect(lipsyncState(path.join(dir, "head.mp4"))).toEqual({ text: "not measured", unmeasured: true });
  });
});
