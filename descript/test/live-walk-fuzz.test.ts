/**
 * `descript live-walk --fuzz`, with no Descript: the steps it makes of a built composition
 * (scripts/live-walk-fuzz.ts), over the offline driver (walk-offline.ts), a few seeds from one build.
 *
 *   FUZZ_SEEDS=0-40 FUZZ_STEPS=4 RUN_EXACT=1 npx vitest run test/live-walk-fuzz.test.ts    more of them (40 is not walked)
 *   FUZZ_KEPT=<episode>/fuzz/<step> …                                                      one step of a live walk, as it was kept
 *   WALK_SAY=1 …                                                                           prints each step
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => (await import("./walk-stand-ins.js")).ownState());
vi.mock("node:child_process", async (orig) => (await import("./walk-stand-ins.js")).programs(await orig()));
vi.mock("../lib/audio/decode-rms.js", async (orig) => ({ ...(await orig<object>()), computeRMS: (await import("./walk-stand-ins.js")).loudness }));
vi.mock("../lib/transport/transport.js", async (orig) => ({ ...(await orig<object>()), getDescriptJWT: (await import("./walk-stand-ins.js")).jwt }));

import { stagesBetween } from "../lib/episode/live-walk.js";
import { fuzzStep, keptIn } from "../scripts/live-walk-fuzz.js";
import { DO } from "../scripts/live-walk-stages.js";
import { holds, keptWalk, walkOf125 } from "./walk-offline.js";

const { FUZZ_KEPT: KEPT, FUZZ_SEEDS = "0-6", FUZZ_STEPS = "3" } = process.env;
const [FIRST, END = FIRST + 1] = FUZZ_SEEDS.split("-").map(Number);
const made: string[] = [state];
afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

if (KEPT) {
  it(`the step kept in ${KEPT}`, async () => {
    const { w, descript, seed, step } = keptWalk(KEPT);
    made.push(path.dirname(w.dir));
    vi.stubGlobal("fetch", descript.fetch);
    await holds(w, "fuzz", fuzzStep(seed, step));
  });
} else {
  let fresh: () => Awaited<ReturnType<typeof walkOf125>>["w"];
  beforeAll(async () => {
    const { w, descript } = await walkOf125();
    made.push(path.dirname(w.dir));
    vi.stubGlobal("fetch", descript.fetch);
    for (const name of stagesBetween(undefined, "in-step")) await holds(w, name, DO[name]);
    const files = fs.mkdtempSync(path.join(os.tmpdir(), "walk-built-")), project = descript.remember(w.project ?? "");
    made.push(files);
    fs.cpSync(w.dir, files, { recursive: true });
    fresh = () => {
      fs.rmSync(w.dir, { recursive: true });
      fs.cpSync(files, w.dir, { recursive: true });
      project();
      return { ...w };
    };
  }, 60_000);

  it("a step walked again from what was kept of it does the same", async () => {
    const w = fresh();
    await holds(w, "fuzz", fuzzStep(FIRST, 0));
    const again = keptWalk(keptIn(w, 0)), { fetch } = globalThis;
    made.push(path.dirname(again.w.dir));
    vi.stubGlobal("fetch", again.descript.fetch);
    try {
      await holds(again.w, "fuzz", fuzzStep(again.seed, again.step));
    } finally {
      vi.stubGlobal("fetch", fetch);
    }
    expect(fs.readFileSync(again.w.draft, "utf8")).toBe(fs.readFileSync(w.draft, "utf8"));
  }, 60_000);

  for (let seed = FIRST; seed < END; seed++) {
    it(`seed ${seed}`, async () => {
      const w = fresh();
      for (let n = 0; n < Number(FUZZ_STEPS); n++) await holds(w, "fuzz", fuzzStep(seed, n));
    }, 120_000);
  }
}
