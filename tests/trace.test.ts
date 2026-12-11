import { describe, expect, it } from "vitest";
import { processName, summary } from "../src/lib/trace";

describe("processName", () => {
  it("names a subprocess by what a runner runs", () => {
    expect(processName('ffmpeg -y -i "a b.mp4" out.mp4')).toBe("ffmpeg");
    expect(processName("npx", ["tsx", "cli/sync-edits.ts", "dir"])).toBe("sync-edits.ts");
    expect(processName("/repo/.venv/bin/python3", ["/repo/scripts/grade-whiten.py", "in.mp4"])).toBe("grade-whiten.py");
    expect(processName("npx remotion render src/index.ts Main out.mp4")).toBe("remotion render");
    expect(processName("bash", ["-o", "pipefail", "-c", "pids=''\nnpx remotion render x"])).toBe("bash -c");
    expect(processName("set -o pipefail; ffmpeg -v error -i x")).toBe("ffmpeg");
  });
});

describe("summary", () => {
  const ev = (name: string, ts: number, dur: number, cat: "stage" | "process" = "stage", tid = 0) => ({
    name,
    cat,
    ph: "X" as const,
    ts: ts * 1e6,
    dur: dur * 1e6,
    pid: 1,
    tid,
  });

  it("nests spans by time, slowest first, and leaves out the small ones", () => {
    const text = summary([
      ev("ffmpeg", 1, 6, "process"),
      ev("proxies", 1, 6.5),
      ev("plan", 7.5, 0.01),
      ev("pipeline", 0.5, 8),
      ev("remotion render", 9, 10, "process"),
      ev("motion render x", 0, 20),
    ]);
    expect(text.split("\n").map((l) => l.replace(/^\s*[\d.]+s\s+\d+%\s\s/, ""))).toEqual([
      "motion render x  (own 2.00s)",
      "  $ remotion render",
      "  pipeline  (own 1.49s)",
      "    proxies  (own 0.50s)",
      "      $ ffmpeg",
    ]);
  });

  it("folds a step repeated many times into one line, and counts background work apart", () => {
    const probes = [0, 1, 2, 3, 4].map((i) => ev("ffprobe", 1 + i, 0.5, "process"));
    const text = summary([ev("motion compile x", 0, 10), ...probes, ev("ffmpeg", 2, 3, "process", 1)]);
    expect(text).toContain("$ ffprobe ×5");
    expect(text).toContain("2.50s");
    expect(text).toContain("1 background subprocess(es)");
  });
});
