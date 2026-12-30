/** music-command.test.ts — `descript music` as a command, against a stand-in store: which runs save, what they
 *  record, their exits, and that a listing asks for no gate. What an operation does: music-ops.test.ts. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), unblock: vi.fn(), preexisting: vi.fn(), save: vi.fn(), loaded: vi.fn(), discard: vi.fn() }));
const [returnGate, addResolved, holding] = vi.hoisted(() => [vi.fn(), vi.fn(), vi.fn()]);
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: returnGate }));
vi.mock("../cli/editor-or-direct.js", () => ({ editorHolding: holding }));
vi.mock("../lib/fst/resolved.js", async (orig) => ({ ...(await orig<typeof import("../lib/fst/resolved.js")>()), addResolved }));
vi.mock("../cli/shared.js", async (orig) => ({ ...(await orig<typeof import("../cli/shared.js")>()), resolveProjectId: async () => ({ jwt: "", projectId: "p" }) }));
vi.mock("../lib/audio/music-sounds.js", () => ({ musicSounds: async () => new Map() }));
vi.mock("../lib/audio/music-levels.js", () => ({ musicLevels: async () => new Map() }));
vi.stubEnv("FST_CHAIN_DIR", "");

import { main } from "../cli/music.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

const project = withMusic(readUiEdit()), argv = process.argv;
let printed: string[];
beforeEach(() => {
  printed = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation((s) => { printed.push(String(s)); return true; });
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => { throw new Error(`exit ${String(code)}`); }) as never);
  for (const f of [...Object.values(store), returnGate, addResolved, holding]) f.mockReset();
  returnGate.mockResolvedValue({ reset: false });
  holding.mockResolvedValue(null);
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" }, stored: project.doc });
  store.loaded.mockReturnValue({ doc: project.doc, name: "fixture", headRef: "a" });
  store.gate.mockReturnValue([]);
  store.preexisting.mockReturnValue([]);
  store.save.mockResolvedValue({ headRef: "b" });
});
afterEach(() => { process.argv = argv; process.exitCode = undefined; vi.restoreAllMocks(); });
const run = (...args: string[]) => { process.argv = ["node", "music", ...args]; return main(); };
const out = () => printed.join("\n");

it("list reads, asks no gate, and as JSON is one line", async () => {
  await run("list", "p", "--comp", MUSIC_COMP, "--json");
  expect(JSON.parse(printed.find((l) => l.startsWith("{"))!)).toMatchObject({ composition: MUSIC_COMP, beds: [{ n: 1, bars: 4, variety: { not: "its recording is not at hand" } }, { n: 2 }, { n: 3 }] });
  expect([returnGate, store.gate, store.save].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
});
it("a verb saves only with --apply, with a row that takes it back", async () => {
  await run("level", "p", "--comp", MUSIC_COMP, "--bed", "2", "--by", "-3");
  expect(store.save).not.toHaveBeenCalled();
  expect(out()).toContain("dry run: nothing saved");
  await run("level", "p", "--comp", MUSIC_COMP, "--bed", "2", "--by", "-3", "--apply");
  expect(store.save).toHaveBeenCalledOnce();
  expect(addResolved.mock.calls[0][1]).toMatchObject([{ op: "music level", comp: MUSIC_COMP, inverse: [{ type: "swapParts" }] }]);
});
it("a list of operations is one run", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "music-ops-")), "ops.json");
  fs.writeFileSync(file, JSON.stringify([{ do: "move", bed: 2, by: 1 }, { do: "remove", bed: 1, spaces: true }]));
  await run("run", "p", file, "--comp", MUSIC_COMP, "--apply");
  const rows = addResolved.mock.calls[0][1] as { op: string; runStamp: { id: string } }[];
  expect(rows.map((r) => r.op)).toEqual(["music move", "music remove"]);
  expect(new Set(rows.map((r) => r.runStamp.id)).size).toBe(1);
});
it("some of it not done is exit 3; what is so already is not saved; an open editor refuses the save", async () => {
  await run("level", "p", "--comp", MUSIC_COMP, "--bed", "2", "--to", "30", "--apply");
  expect(process.exitCode).toBe(3);
  store.save.mockClear();
  await run("space", "p", "--comp", MUSIC_COMP, "--at", "20", "--seconds", "0", "--apply");
  expect(out()).toContain("so already");
  holding.mockResolvedValue({ projectId: "p" });
  await expect(run("remove", "p", "--comp", MUSIC_COMP, "--all", "--apply")).rejects.toThrow("the editor has this project open");
  expect(store.save).not.toHaveBeenCalled();
});
it("a score that is no score, or names a word that is not said, ends before anything is fetched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "music-add-")), file = path.join(dir, "score.json");
  const add = (score: object) => { fs.writeFileSync(file, JSON.stringify(score)); return run("add", "p", file, "--comp", MUSIC_COMP); };
  await expect(add({ take: "/none.wav" })).rejects.toThrow("exit 2");
  expect(out()).toContain("needs bpm and pieces and in");
  expect(store.load).not.toHaveBeenCalled();
  await expect(add({ take: "/none.wav", bpm: 120, in: "end:zyzzyva#1", pieces: [{ bar: 0, bars: 1 }] })).rejects.toThrow("zyzzyva");
  expect([returnGate, store.save].map((f) => f.mock.calls.length)).toEqual([0, 0]);
});
it.each([[["add", "p"], "Usage"], [["move", "p", "--bed", "1"], "music move: needs one of"], [["remove", "p", "--bed", "1", "--all"], "give one of them"], [["run", "p"], "Usage"], [["fly", "p"], "Usage"]])("%j is not a command line", async (args, why) => {
  await expect(run(...args)).rejects.toThrow("exit 2");
  expect(out()).toContain(why);
});
