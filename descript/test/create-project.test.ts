/** `descript create` / `set-video`: a file name is an argument, never shell text; the transcription wait ends. */
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeVideo, waitForPipeline } from "../cli/create-project.js";
import { probe } from "../cli/set-video.js";

afterEach(() => void vi.unstubAllEnvs());
it.each([["create", (f: string) => probeVideo(f)], ["set-video", (f: string) => probe(f)]])("%s: a quote or $(…) in a file name reaches ffprobe as it is", (_, read) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ffprobe-"));
  // a stand-in ffprobe that answers for a file that is there
  fs.writeFileSync(path.join(dir, "ffprobe"), '#!/bin/sh\nfor f; do :; done\n[ -f "$f" ] || exit 1\necho \'{"streams":[{"codec_type":"video","width":640,"height":360,"r_frame_rate":"25/1"}],"format":{"duration":"2.5"}}\'\n', { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
  const file = path.join(dir, `a "b" $(touch ${path.basename(dir)}-ran).mp4`);
  fs.writeFileSync(file, "x");
  expect(read(file)).toMatchObject({ width: 640, height: 360 });
  expect(fs.existsSync(`${path.basename(dir)}-ran`)).toBe(false);
});

const wait = (states: (string | { state: string; error?: unknown })[], deadline: number) => {
  let t = 0;
  const seen: string[] = [];
  const run = waitForPipeline(async () => {
    const s = states.length > 1 ? states.shift()! : states[0];
    return typeof s === "string" ? { state: s } : s;
  }, { name: "Pipeline ab", deadline, now: () => t, sleep: async (ms) => void (t += ms), onWait: (s) => void seen.push(s) });
  return { run, seen, clock: () => t };
};
it("waits until the transcription is completed", async () => {
  const w = wait(["queued", "running", "completed"], 60_000);
  expect((await w.run).state).toBe("completed");
  expect(w.seen).toEqual(["queued", "running"]);
});
it("stops at the timeout, saying the files are uploaded", async () => {
  const w = wait(["running"], 60_000);
  await expect(w.run).rejects.toThrow(/Pipeline ab is still "running" at the --timeout\. The files are uploaded/);
  expect(w.clock()).toBe(60_000);
});
it("stops at a failure", async () => {
  await expect(wait([{ state: "failed", error: "no speech" }], 60_000).run).rejects.toThrow('Pipeline ab failed: "no speech"');
});
