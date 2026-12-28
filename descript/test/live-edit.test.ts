/** How a live-edit command ends (cli/live-edit.ts), against a stand-in store. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const addResolved = vi.hoisted(() => vi.fn());
vi.mock("../lib/fst/resolved.js", async (orig) => ({ ...(await orig<typeof import("../lib/fst/resolved.js")>()), addResolved }));

import { driftVerdict, finishLiveEdit, liveEditVerdict, type LiveEdit } from "../cli/live-edit.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

const project = { tracks: [], sequences: [], compositions: [], doc: {} } as unknown as ResolvedProject;
const row = { op: "x", runStamp: { id: "r" } } as unknown as ActionEntry;
const store = { gate: vi.fn(), unblock: vi.fn(() => []), preexisting: vi.fn(), loaded: vi.fn(), save: vi.fn(), discard: vi.fn() };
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
    expect(await end({ apply: true, step: 4, note: { ops: ["swap"] }, history: [{ op: "a", pre: project, rows: () => [row] }] })).toBe(true);
    // a command whose --force is not about the gate never sends force to the save
    expect(store.save).toHaveBeenCalledExactlyOnceWith("p", project, { note: { ops: ["swap"] } });
    expect(addResolved).toHaveBeenCalledExactlyOnceWith("p", [{ ...row, maker: { command: "a command" } }]);
    expect(out()).toMatch(/\n4\. Save gate[\s\S]*\n5\. Saving live edit[\s\S]*Recorded 1 History row\./);
  });

  it("refused by the gate: exit 1, not saved, no rows", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    await expect(end({ apply: true, forcePastGate: false, refusedNote: "The upload stays.", history: [{ op: "a", pre: project, rows: () => [row] }] })).rejects.toThrow("exit 1");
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
    expect(await end({ apply: true, history: [{ op: "a", pre: project, rows: () => [row] }] })).toBe(true);
    expect(out()).toMatch(/the edit is saved, but its 1 row\(s\) could not be recorded: disk full/);
  });

  it("one step whose rows cannot be worked out does not lose the others'", async () => {
    expect(await end({ apply: true, history: [{ op: "the cut", pre: project, rows: () => { throw new Error("no lane"); } }, { op: "b", pre: project, rows: () => [row] }] })).toBe(true);
    expect(addResolved).toHaveBeenCalledExactlyOnceWith("p", [{ ...row, maker: { command: "a command" } }]);
    expect(out()).toMatch(/rows for the cut could not be worked out: no lane/);
  });

  it("a save that fails is the command's failure, and records nothing", async () => {
    store.save.mockRejectedValue(new Error("stale base"));
    await expect(end({ apply: true, history: [{ op: "a", pre: project, rows: () => [row] }] })).rejects.toThrow("stale base");
    expect(addResolved).not.toHaveBeenCalled();
  });
});

describe("liveEditVerdict", () => {
  const two = ["two clips have one id", "text drift"];
  // [what, the edit, the gate's findings, refused, its last line]
  it.each<[string, Parameters<typeof liveEditVerdict>[0], string[] | null, boolean, RegExp | undefined]>([
    ["dry run, clean", { apply: false }, [], false, /nothing saved; pass --apply to save/],
    ["dry run, clean, its own way to save", { apply: false, toSave: "run without --dry-run to save" }, [], false, /; run without --dry-run to save\)/],
    ["dry run, findings", { apply: false }, two, true, /the save would be refused/],
    ["dry run, findings, --force passes the gate", { apply: false, forcePastGate: true }, two, false, /pass --apply to save/],
    ["dry run, --force passes the gate, not a refusal", { apply: false, forcePastGate: true, refusals: ["no"] }, two, true, /the save would be refused/],
    ["apply, clean", { apply: true }, [], false, undefined],
    ["apply, findings", { apply: true }, two, true, /^\nNot saved: the save gate failed\.$/],
    ["apply, --force not given though the command has one", { apply: true, forcePastGate: false }, two, true, /the save gate failed/],
    ["apply, a refusal beside findings", { apply: true, refusals: ["a", "b"], refusedNote: "The upload stays." }, two, true, /Not saved: the save gate failed; a; b\. The upload stays\.$/],
    ["apply, forced, the gate not asked", { apply: true, forcePastGate: true }, null, false, undefined],
    ["apply, forced, a refusal", { apply: true, forcePastGate: true, refusals: ["ids left dangling"] }, null, true, /^\nNot saved: ids left dangling\.$/],
  ])("%s", (_, e, findings, refused, ending) => {
    const v = liveEditVerdict(e, findings, 0);
    expect([v.refused, v.exit]).toEqual([refused, refused ? 1 : 0]);
    if (ending) expect(v.ending).toMatch(ending);
    else expect(v.ending).toBeUndefined();
    expect(v.lines.some((l) => l.includes("clean:"))).toBe(findings?.length === 0);
    for (const said of [...(findings ?? []), ...(e.refusals ?? [])]) expect(v.lines.join("\n")).toContain(said);
  });
});

describe("driftVerdict", () => {
  it("new drift is a refusal, listed up to six", () => {
    const fresh = Array.from({ length: 8 }, (_, i) => ({ layer: "composition" as const, key: `${i}`, message: `clip ${i}` }));
    const v = driftVerdict([], fresh);
    expect(v.refusals).toEqual(["8 new text/alignment drift issue(s) after the roll-up (--force does not save past these)"]);
    expect(v.lines).toHaveLength(6);
  });
  it("old drift is said, and refuses nothing", () => {
    expect(driftVerdict([{ layer: "composition", key: "1", message: "clip 1, as it was" }], [{ layer: "composition", key: "1", message: "clip 1" }])).toEqual({ lines: [expect.stringContaining("in the project already"), expect.stringContaining("No new")], refusals: [] });
  });
});
