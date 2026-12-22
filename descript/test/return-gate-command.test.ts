/** What a command does about the return gate's answer (cli/return-gate.ts), and that a reset is saved only then. */
import { afterEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ store: { load: vi.fn(), save: vi.fn(), discard: vi.fn(), rawCommitLog: vi.fn() }, on: vi.fn() }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return h.store; } }));
vi.mock("../lib/episode/return-gate.js", async (orig) => ({ ...(await orig<typeof import("../lib/episode/return-gate.js")>()), needsComparison: () => true, returnGateOn: h.on, returnGateRows: () => [] }));
vi.mock("../lib/episode/pointers.js", async (orig) => ({ ...(await orig<typeof import("../lib/episode/pointers.js")>()), dataTomlForProject: () => null }));

import { gateStep, returnGateBeforeEdit } from "../cli/return-gate.js";
import type { GateAction } from "../lib/episode/return-gate.js";

const answer = (action: GateAction, steps = 0, message = "why") =>
  ({ verdict: { action, proceed: action !== "stop" && action !== "alarm", message }, ...(action === "reset" ? { reset: { steps: Array(steps).fill({ op: "reset-sequence-words" }), project: { doc: {} } } } : {}) }) as unknown as Parameters<typeof gateStep>[0];

it.each<[GateAction, number, boolean, ReturnType<typeof gateStep>]>([
  ["notice", 0, false, { act: "go on", warn: [], say: ["why"] }],
  ["stop", 0, false, { act: "stop", warn: ["\nwhy\n"], say: [] }],
  ["alarm", 0, false, { act: "stop", warn: ["\nwhy\n"], say: [] }],
  ["stop", 0, true, { act: "go on", warn: ["\nwhy\n", "   (a run that applies changes would stop here; this one writes nothing, so it goes on)"], say: [] }],
  ["reset", 2, false, { act: "reset", warn: [], say: ["why"] }],
  ["reset", 0, false, { act: "go on", warn: [], say: ["why"] }],
  ["reset", 2, true, { act: "go on", warn: [], say: ["why", "   --dry-run: the reset is not written; what follows is computed against the app's text."] }],
])("%s with %i step(s), dry run %s", (action, steps, dryRun, want) => expect(gateStep(answer(action, steps), dryRun)).toEqual(want));
it("says nothing when there is nothing to say", () => expect(gateStep(answer("proceed", 0, ""), false)).toEqual({ act: "go on", warn: [], say: [] }));

afterEach(() => void vi.restoreAllMocks());
it.each<[GateAction, boolean, number, number[]]>([["reset", false, 1, []], ["reset", true, 0, []], ["stop", false, 0, [4]], ["stop", true, 0, []]])("%s, dry run %s: %i save(s), exits %j", async (action, dryRun, saves, codes) => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const exits: unknown[] = [];
  vi.spyOn(process, "exit").mockImplementation(((c: unknown) => void exits.push(c)) as never);
  for (const f of Object.values(h.store)) f.mockReset();
  h.store.load.mockResolvedValue({ project: {} });
  h.store.rawCommitLog.mockResolvedValue([]);
  h.on.mockReturnValue(answer(action, 1));
  await returnGateBeforeEdit("", "p", { dryRun });
  expect(h.store.save).toHaveBeenCalledTimes(saves);
  expect(h.store.discard).toHaveBeenCalledTimes(1 - saves);
  expect(exits).toEqual(codes);
});
