/** How a live-edit command ends (cli/live-edit.ts), against a stand-in store. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const addResolved = vi.hoisted(() => vi.fn());
vi.mock("../lib/fst/resolved.js", async (orig) => ({ ...(await orig<typeof import("../lib/fst/resolved.js")>()), addResolved }));

import { finishLiveEdit, type LiveEdit } from "../cli/live-edit.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

const project = {} as ResolvedProject;
const row = { op: "x" } as unknown as ActionEntry;
const store = { gate: vi.fn(), preexisting: vi.fn(), save: vi.fn(), discard: vi.fn() };
let printed: string[];

beforeEach(() => {
  printed = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
  for (const f of [...Object.values(store), addResolved]) f.mockReset();
  store.gate.mockReturnValue([]);
  store.preexisting.mockReturnValue([]);
});
afterEach(() => vi.restoreAllMocks());

const end = (over: Partial<LiveEdit> = {}) => finishLiveEdit({ store, projectId: "p", project, apply: false, ...over });
const out = () => printed.join("\n");

describe("a dry run", () => {
  it("clean: says how to save, and saves nothing", async () => {
    expect(await end()).toBe(false);
    expect(store.gate).toHaveBeenCalledExactlyOnceWith("p", project);
    expect(store.save).not.toHaveBeenCalled();
    expect(store.discard).toHaveBeenCalledWith("p");
    expect(out()).toMatch(/clean: [\s\S]*dry run: nothing saved; pass --apply to save/);
  });

  it("exits 1 when the gate would refuse the save", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    await expect(end()).rejects.toThrow("exit 1");
    expect(out()).toMatch(/1 finding\(s\): the save is refused\n {5}two clips have one id[\s\S]*the save would be refused/);
    expect(out()).not.toContain("clean");
  });

  it("exits 1 on the command's own reason with a clean gate, and tells the verdict first", async () => {
    const onVerdict = vi.fn();
    await expect(end({ refusals: ["the round trip failed"], onVerdict })).rejects.toThrow("exit 1");
    expect(onVerdict).toHaveBeenCalledExactlyOnceWith(true);
    expect(out()).toContain("✗ the round trip failed");
  });

  it("with a --force that saves past the gate: the findings, and no exit 1", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    expect(await end({ forcePastGate: true })).toBe(false);
    expect(out()).toMatch(/--force saves past them\n {5}two clips have one id/);
  });

  it("counts apart the errors the project already had", async () => {
    store.preexisting.mockReturnValue(["old", "older"]);
    await end();
    expect(out()).toContain("2 structural error(s) were already in the project");
  });
});

describe("--apply", () => {
  it("saves, with the note, then records the rows", async () => {
    addResolved.mockImplementation(() => expect(store.save).toHaveBeenCalled());
    expect(await end({ apply: true, step: 4, note: { ops: ["swap"] }, history: [{ what: "a", rows: () => [row] }] })).toBe(true);
    // a command whose --force is not about the gate never sends force to the save
    expect(store.save).toHaveBeenCalledExactlyOnceWith("p", project, { note: { ops: ["swap"] } });
    expect(addResolved).toHaveBeenCalledExactlyOnceWith("p", [row]);
    expect(out()).toMatch(/\n4\. Save gate[\s\S]*\n5\. Saving live edit[\s\S]*Recorded 1 History row\./);
  });

  it("refused by the gate: exit 1, not saved, no rows", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    await expect(end({ apply: true, forcePastGate: false, refusedNote: "The upload stays.", history: [{ what: "a", rows: () => [row] }] })).rejects.toThrow("exit 1");
    expect(store.save).not.toHaveBeenCalled();
    expect(addResolved).not.toHaveBeenCalled();
    expect(out()).toContain("Not saved: the save gate failed. The upload stays.");
  });

  it("--force that saves past the gate leaves the findings to the save, which prints them", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    expect(await end({ apply: true, forcePastGate: true })).toBe(true);
    expect(store.gate).not.toHaveBeenCalled();
    expect(store.save).toHaveBeenCalledWith("p", project, { force: true });
  });

  it("no --force gets past the command's own reasons", async () => {
    await expect(end({ apply: true, forcePastGate: true, refusals: ["ids left dangling"] })).rejects.toThrow("exit 1");
    expect(store.save).not.toHaveBeenCalled();
  });

  it("nothing changed: said, not saved", async () => {
    expect(await end({ apply: true, nothing: "Nothing to change." })).toBe(false);
    expect(store.save).not.toHaveBeenCalled();
    expect(store.discard).toHaveBeenCalledWith("p");
  });

  it("a log that cannot be written does not fail the edit", async () => {
    addResolved.mockImplementation(() => { throw new Error("disk full"); });
    expect(await end({ apply: true, history: [{ what: "a", rows: () => [row] }] })).toBe(true);
    expect(out()).toMatch(/the edit is saved, but its 1 row\(s\) could not be recorded: disk full/);
  });

  it("one step whose rows cannot be worked out does not lose the others'", async () => {
    expect(await end({ apply: true, history: [{ what: "the cut", rows: () => { throw new Error("no lane"); } }, { what: "b", rows: () => [row] }] })).toBe(true);
    expect(addResolved).toHaveBeenCalledExactlyOnceWith("p", [row]);
    expect(out()).toMatch(/rows for the cut could not be worked out: no lane/);
  });

  it("a save that fails is the command's failure, and records nothing", async () => {
    store.save.mockRejectedValue(new Error("stale base"));
    await expect(end({ apply: true, history: [{ what: "a", rows: () => [row] }] })).rejects.toThrow("stale base");
    expect(addResolved).not.toHaveBeenCalled();
  });
});
