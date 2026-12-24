/** The batch spreads and the labels they cut by (cli/edit-project.ts `labelsForSpread`). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentLabels } from "../lib/labels.js";
type NotToday = { name: string; is: CurrentLabels["is"]; why: string };
const mocked = vi.hoisted(() => ({ ensure: vi.fn(), notCurrent: vi.fn() }));
vi.mock("../cli/ensure-labels.js", async (orig) => ({ ...(await orig<typeof import("../cli/ensure-labels.js")>()), ensureLabels: mocked.ensure }));
vi.mock("../lib/labels.js", async (orig) => ({ ...(await orig<typeof import("../lib/labels.js")>()), notCurrent: mocked.notCurrent }));
// no sound: the op ends right after the labels are seen to
vi.mock("../lib/audio/resolve-energy.js", async (orig) => ({ ...(await orig<typeof import("../lib/audio/resolve-energy.js")>()), resolveTrackEnergyAsync: async () => [] }));

import { runOperation } from "../cli/edit-project.js";
import { tierEdit } from "./ui-edit-slice.js";

const older: NotToday = { name: "Don", is: "older", why: "labels made from older words" };
const missing: NotToday = { name: "Adam", is: "missing", why: "no labels" };
let said: string[], state: NotToday[];
beforeEach(() => {
  said = [];
  vi.spyOn(console, "log").mockImplementation((x) => void said.push(String(x)));
  mocked.notCurrent.mockReset().mockImplementation(() => state);
  mocked.ensure.mockReset().mockImplementation(async () => void (state = state.filter((l) => l.is === "missing")));
});
afterEach(() => void vi.restoreAllMocks());

describe.each(["spread-crosstalk", "spread-tight-seam"] as const)("%s", (op) => {
  const run = () => runOperation({ op, options: {} } as Parameters<typeof runOperation>[0], tierEdit(), { projectId: "p", fetchAudio: async () => "" } as unknown as Parameters<typeof runOperation>[2]);

  it("today's labels: nothing to do or say", async () => {
    state = [];
    await run();
    expect([mocked.ensure.mock.calls.length, said.filter((l) => l.includes("labels"))]).toEqual([0, []]);
  });
  it("older ones are made again first", async () => {
    state = [older];
    await run();
    expect(mocked.ensure).toHaveBeenCalledOnce();
    expect(said.filter((l) => l.includes("labels"))).toEqual([]);
  });
  it("still older after that: it stops", async () => {
    state = [older];
    mocked.ensure.mockResolvedValue(undefined);
    await expect(run()).rejects.toThrow(/Don: labels made from older words, and they could not be made again/);
  });
  it("none: it goes on by the transcript, and says so", async () => {
    state = [missing];
    await run();
    expect(mocked.ensure).not.toHaveBeenCalled();
    expect(said.join("\n")).toMatch(/Adam: no labels; its spreads are placed by the transcript's word times/);
  });
});
