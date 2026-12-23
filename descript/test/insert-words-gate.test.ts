/** What `insert-words` says about the save gate, run whole against a stand-in store. */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), preexisting: vi.fn(), save: vi.fn(), loaded: vi.fn(), discard: vi.fn() }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));

import { main } from "../cli/insert-words.js";
import { sliceEdit } from "./ui-edit-slice.js";

const argv = process.argv;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insert-words-"));
let printed: string[];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}: ${printed.join("\n")}`); });
  for (const f of Object.values(store)) f.mockReset();
  store.preexisting.mockReturnValue([]);
  const project = sliceEdit();
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" } });
  // one word in the first second-long pause of the first track
  const track = project.tracks[0];
  const i = track.formattedWords.findIndex((w, n, all) => n > 0 && w.startTime - all[n - 1].endTime > 1);
  const start = track.formattedWords[i].startTime - 0.5;
  const plan = path.join(dir, "plan.json");
  fs.writeFileSync(plan, JSON.stringify({ [track.scene.name!]: [{ word: "hello", start, end: start + 0.3 }] }));
  process.argv = ["node", "x", "p", plan];
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

it("a dry run asks the save gate, and prints what it found", async () => {
  store.gate.mockReturnValue(["two clips have one id"]);
  await expect(main()).rejects.toThrow("exit 1");
  expect(store.gate).toHaveBeenCalledOnce();
  expect(printed.join("\n")).toMatch(/1 finding\(s\): the save is refused\n {5}two clips have one id/);
  expect(store.save).not.toHaveBeenCalled();
});

it("a dry run says the gate is clean only when it is", async () => {
  store.gate.mockReturnValue([]);
  await main();
  expect(printed.join("\n")).toMatch(/clean: no new structural errors[\s\S]*pass --apply to save/);
  expect(store.save).not.toHaveBeenCalled();
});

it("--apply saves without force: the gate decides", async () => {
  store.gate.mockReturnValue([]);
  process.argv.push("--apply");
  await main();
  expect(store.save).toHaveBeenCalledWith("p", expect.anything(), { force: false, oldFindingsOk: true });
});
