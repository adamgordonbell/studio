/** What `insert-words` says about the save gate, run whole against a stand-in store. */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), save: vi.fn(), discard: vi.fn() }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));

import { main } from "../cli/insert-words.js";
import { freshProject } from "./fst-commit-fuzz-util.js";

const argv = process.argv;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insert-words-"));
let printed: string[];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}: ${printed.join("\n")}`); });
  for (const f of Object.values(store)) f.mockReset();
  const project = freshProject();
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" } });
  // one word in the first second-long pause of the first track
  const track = project.tracks[0];
  const i = track.formattedWords.findIndex((w, n, all) => n > 0 && w.startTime - all[n - 1].endTime > 1);
  const start = track.formattedWords[i].startTime - 0.5;
  const plan = path.join(dir, "plan.json");
  fs.writeFileSync(plan, JSON.stringify({ [track.scene.name!]: [{ word: "hello", start, end: start + 0.3 }] }));
  process.argv = ["node", "insert-words.ts", "p", plan];
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

const gateLines = () => printed.filter((l) => l.includes("save gate"));

it("a dry run asks the save gate, and prints what it found", async () => {
  store.gate.mockReturnValue(["two clips have one id"]);
  await main();
  expect(store.gate).toHaveBeenCalledOnce();
  expect(gateLines()).toEqual([expect.stringContaining("1 problem")]);
  expect(printed.join("\n")).toContain("two clips have one id");
  expect(store.save).not.toHaveBeenCalled();
});

it("a dry run says the gate would pass only when it does", async () => {
  store.gate.mockReturnValue([]);
  await main();
  expect(gateLines()).toEqual(["save gate: would pass"]);
});

it("--apply claims nothing about the gate: the forced save prints its own problems", async () => {
  process.argv.push("--apply");
  await main();
  expect(gateLines()).toEqual([]);
  expect(store.save).toHaveBeenCalledWith("p", expect.anything(), { force: true });
});
