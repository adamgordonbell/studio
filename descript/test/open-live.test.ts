/** The order in which a command opens a project it may write to (cli/open-live.ts). */
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), did: [] as string[] }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return { load: h.load }; } }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({ skip: false, full: false }), returnGateBeforeEdit: h.gate }));

import { openLive, type Opening } from "../cli/open-live.js";

let reset: boolean;
beforeEach(() => {
  h.did.length = 0;
  reset = false;
  let loads = 0;
  h.load.mockReset().mockImplementation(async () => (h.did.push("load"), { project: { n: ++loads }, projectInfo: { name: "x" } }));
  h.gate.mockReset().mockImplementation(async (_, o: { dryRun: boolean }) => (h.did.push(o.dryRun ? "gate, dry" : "gate"), { reset }));
});
const open = <T>(o: Partial<Opening<T>> & Pick<Opening<T>, "resolve">) => openLive("", "p", { apply: true, ...o });
const nth = (p: unknown) => (h.did.push("resolve"), (p as { n: number }).n);

it("a name that means nothing is refused before the gate, which can save a reset", async () => {
  await expect(open({ resolve: () => { throw new Error("no such composition"); } })).rejects.toThrow("no such composition");
  expect(h.did).toEqual(["load"]);
});

it("after a reset the project, and what the names mean in it, are the new ones", async () => {
  reset = true;
  const o = await open({ resolve: nth });
  expect(h.did).toEqual(["load", "resolve", "gate", "load", "resolve"]);
  expect(o).toMatchObject({ project: { n: 2 }, target: 2 });
});

it("with no reset one load does", async () => {
  expect(await open({ resolve: nth })).toMatchObject({ target: 1 });
  expect(h.did).toEqual(["load", "resolve", "gate"]);
});

it("whether it writes can hang on what the name matched; a listing never asks the gate", async () => {
  await open({ resolve: nth, apply: (n) => n > 1 });
  await open({ resolve: nth, gate: false });
  expect(h.did).toEqual(["load", "resolve", "gate, dry", "load", "resolve"]);
});
