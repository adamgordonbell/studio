/**
 * The walk `descript live-walk` makes of real Descript, made offline of episode 125: the same stages with the
 * same assertions (scripts/live-walk-stages.ts), the same commands run whole, against a Descript in memory.
 * What stands in for the network, the sound and the tiler: walk-stand-ins.ts.
 *
 *   WALK_SAY=1 RUN_EXACT=1 npx vitest run test/live-walk-offline.test.ts    prints each stage's line
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const state = await vi.hoisted(async () => (await import("./walk-stand-ins.js")).ownState());
vi.mock("node:child_process", async (orig) => (await import("./walk-stand-ins.js")).programs(await orig()));
vi.mock("../lib/audio/decode-rms.js", async (orig) => ({ ...(await orig<object>()), computeRMS: (await import("./walk-stand-ins.js")).loudness }));
vi.mock("../lib/transport/transport.js", async (orig) => ({ ...(await orig<object>()), getDescriptJWT: (await import("./walk-stand-ins.js")).jwt }));

import { stagesBetween } from "../lib/episode/live-walk.js";
import { DO, teardown, type Walk } from "../scripts/live-walk-stages.js";
import type { MemoryDescript } from "./memory-descript.js";
import { holds, SOURCE, walkOf125 } from "./walk-offline.js";

let w: Walk, descript: MemoryDescript, source: string;
beforeAll(async () => {
  ({ w, descript } = await walkOf125());
  vi.stubGlobal("fetch", descript.fetch);
  source = JSON.stringify(descript.docOf(SOURCE));
});
afterAll(() => { for (const d of [path.dirname(w.dir), state]) fs.rmSync(d, { recursive: true, force: true }); });

for (const name of stagesBetween()) it(name, () => holds(w, name, DO[name]));

it("teardown: the sandbox is gone, and the source is as it was", async () => {
  await holds(w, "teardown", teardown);
  expect([...descript.names().keys()]).toEqual([SOURCE]);
  expect(JSON.stringify(descript.docOf(SOURCE)) === source).toBe(true);
});
