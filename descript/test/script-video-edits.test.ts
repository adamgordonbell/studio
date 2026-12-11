import { describe, expect, it } from "vitest";
import { setVideoEdits } from "../lib/script-video-edits.js";

const SCRIPT = `VIDEO main main.mp4
VIDEO head head.mp4 cuts=old.cuts
KIT ~/kits/demo-kit

**Getting** a merged change
> [1]: graphic panel-stages pos=full
`;

describe("setVideoEdits", () => {
  it("adds edits= to matching VIDEO lines, replaces an old cuts=, and keeps everything else", () => {
    const r = setVideoEdits(SCRIPT, [
      { name: "main", edits: "camera.edits.msm" },
      { name: "head", edits: "camera.edits.msm" },
    ]);
    expect(r.script.split("\n").slice(0, 2)).toEqual([
      "VIDEO main main.mp4 edits=camera.edits.msm",
      "VIDEO head head.mp4 edits=camera.edits.msm",
    ]);
    expect(r.script.split("\n").slice(2)).toEqual(SCRIPT.split("\n").slice(2));
    expect(r.updated).toEqual(["main", "head"]);
  });

  it("reports tracks the script has no VIDEO line for, and re-running is a no-op", () => {
    const once = setVideoEdits(SCRIPT, [{ name: "head", edits: "a.edits.msm" }, { name: "wide", edits: "w.edits.msm" }]);
    expect(once.missing).toEqual(["wide"]);
    expect(setVideoEdits(once.script, [{ name: "head", edits: "a.edits.msm" }]).script).toBe(once.script);
  });
});
