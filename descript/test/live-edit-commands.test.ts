/**
 * What only a whole command can show: that it hands its flags and its edited document on. Each runs
 * against a stand-in store, once per wiring. What it decides is tested as plain functions: the save
 * verdict (live-edit.test.ts), the flags (cli-flags.test.ts), `edit`'s plan (edit-plan.test.ts),
 * lint's rules and report (lint-command.test.ts), names (pick-comp.test.ts, choose-sequence.test.ts).
 * All on the slice; the exact tier runs one command that writes on the whole episode besides.
 */
import { freeze } from "immer";
import { asRef } from "../lib/clock-types.js";
import type { RefT } from "../lib/clock-types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), unblock: vi.fn(), preexisting: vi.fn(), save: vi.fn(), loaded: vi.fn(), discard: vi.fn(), commitLog: vi.fn() }));
const fetched = vi.hoisted(() => vi.fn());
const returnGate = vi.hoisted(() => vi.fn());
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
// `lint` fetches the document itself; nothing here may reach the network
vi.mock("../lib/transport/fetch.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/fetch.js")>()), createBackup: fetched }));
vi.stubEnv("FST_CHAIN_DIR", ""); // no real episode's data.toml is read
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: returnGate }));
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));

import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { sliceEdit, WHOLE } from "./ui-edit-slice.js";
import { uiEdit } from "./exact-fixtures.js";
import { ourCommands } from "./our-files.js";
import { DAMAGE } from "./gate-damage.js";
import { problemLine, saveGate, type SaveGateOptions } from "../lib/save-gate.js";

const argv = process.argv;
const heading = fileURLToPath(new URL("./fixtures/one-heading.md", import.meta.url));
let printed: string[];
let exits: unknown[];
const out = () => printed.join("\n");

beforeEach(() => {
  printed = [];
  exits = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
    exits.push(code);
    throw new Error("ended");
  }) as never);
  for (const f of [...Object.values(store), fetched]) f.mockReset();
  returnGate.mockReset().mockResolvedValue({ reset: false });
  onFixture(sliceEdit());
});
/** The stand-in store holds `fixture`, with a marker in its first composition. */
function onFixture(fixture: Project) {
  const project = applyEdits(fixture, []);
  const comp = project.doc.compositions.find((c) => c.name === COMP)!;
  comp.timeline.noAudioTrack = { components: [{ type: "markerComponent", id: "m1", text: "Old", tauAnchor: { tauId: comp.timeline.superTau.taus[0].id, location: 0 } }] } as never;
  store.load.mockImplementation((_id: string, o?: { share?: boolean }) => {
    if (o?.share) freeze(project.doc, true); // as the store does
    return Promise.resolve({ project, projectInfo: { name: "fixture" }, stored: fixture.doc });
  });
  store.preexisting.mockReturnValue([]);
  store.unblock.mockReturnValue([]);
  fetched.mockResolvedValue({ doc: fixture.doc, project: { name: "fixture" } });
}
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

const COMMANDS: [string, string, string[]][] = [
  ["edit", "edit-project", ["create-composition", "p", "--name", "whole", "--dry-run"]],
  ["lint --fix", "lint-project", ["p", "--comp", COMP, "--fix", "--dry-run", "--rule", "tau-contiguous-split"]],
  ["markers --from", "markers", ["p", "--comp", COMP.toUpperCase(), "--from", heading, "--dry-run"]],
  ["set-video", "set-video", ["p", "--dry-run"]],
];

const FILES = ourCommands("cli/edit-project.ts", "cli/lint-project.ts", "cli/markers.ts", "cli/set-video.ts", "cli/replace-sequence-transcript.ts", "cli/fix-run.ts", "cli/patch-word.ts", "cli/build-project.ts");
/** Run a command to its end: its last line, or its first exit. The file is loaded once for all. */
async function run(file: string, args: string[]) {
  process.argv = ["node", "", ...args];
  const { main } = (await FILES.load(file, false)) as { main: () => Promise<void> };
  process.argv = ["node", FILES.path(file), ...args];
  await main().catch((e) => {
    if ((e as Error).message !== "ended") throw e;
  });
}

/** Something for `lint --fix` to fix. */
const needsFixing = async (file: string) => { if (file === "lint-project") await splitClips(COMP); };

// --dry-run reaches the ending: the gate is asked, its refusal is the exit code, nothing is saved
it.each(COMMANDS)("%s --dry-run: a save the gate would refuse is exit 1", async (_, file, args) => {
  await needsFixing(file);
  store.gate.mockReturnValue(["two clips have one id"]);
  await run(file, args);
  expect(out()).toContain("two clips have one id");
  expect(exits[0]).toBe(1);
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

// and --force reaches it too
it.each(COMMANDS.filter(([name]) => name !== "set-video"))("%s --dry-run --force: the save would go past the gate, so not exit 1", async (_, file, args) => {
  await needsFixing(file);
  store.gate.mockReturnValue(["two clips have one id"]);
  await run(file, [...args, "--force"]);
  expect(out()).toContain("--force saves past them");
  expect(exits).toEqual([]);
}, 90_000);

// --sequence reaches the choice (choose-sequence.test.ts): the first is not taken in its place
it("replace-sequence-transcript --seq of no sequence there is: exit 2", async () => {
  await run("replace-sequence-transcript", ["p", heading, "--seq", "no such sequence"]);
  expect(out()).toContain('sequence "no such sequence" not found');
  expect(exits[0]).toBe(2);
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

// the name in use and what the project's log says of it reach the verdict (build-verdict.test.ts)
it("build --dry-run is refused where the save would be, with the plan printed", async () => {
  const { project } = (await store.load()) as { project: Project };
  const voices = project.tracks.map((t) => t.scene.name);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-dry-"));
  const draft = path.join(dir, "draft.md");
  fs.writeFileSync(draft, project.tracks.map((t) => `> ${t.scene.name}: ${t.alignment.slice(t.alignment.length >> 1).slice(0, 12).map((w) => w.word).join(" ")}\n`).join("\n"));
  const args = ["p", "--draft", draft, "--no-label", "--speakers", voices.map((v) => `${v}:${v}`).join(","), "--dry-run", "--name"];
  try {
    await expect(run("build-project", [...args, COMP])).rejects.toThrow("already exists");
    expect(out()).toMatch(/[1-9]\d* placed with audio/);
    store.commitLog.mockResolvedValue({ commits: [], partial: false });
    await expect(run("build-project", [...args, COMP, "--replace"])).rejects.toThrow("--discard-comp-edits");
    await run("build-project", [...args, "a new name"]);
    expect(out()).toContain("--dry-run: no changes applied");
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

/** The fixture with a second composition, so an unnamed one is a guess. */
async function twoCompositions() {
  const { doc } = (await store.load()).project as ReturnType<typeof sliceEdit>;
  store.load.mockClear();
  const project = applyEdits(resolveProject({ ...doc, compositions: doc.compositions.filter((c) => c.name === COMP) }), [{ type: "copyComposition", sourceCompositionName: COMP, newName: "Other cut" }]);
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" }, stored: structuredClone(project.doc) });
  fetched.mockResolvedValue({ doc: structuredClone(project.doc), project: { name: "fixture" } });
}

type Project = ReturnType<typeof sliceEdit>;
const clips = (p: Project, name: string) => p.compositions.find((c) => c.composition.name === name)!.taus;

/** The loaded project, only the compositions `names` in it, each with its longest clip stored as two. */
async function splitClips(...names: string[]): Promise<Project> {
  await twoCompositions();
  let { project } = (await store.load()) as { project: Project };
  store.load.mockClear();
  project = resolveProject({ ...project.doc, compositions: project.doc.compositions.filter((c) => names.includes(c.name ?? "")) });
  for (const name of names) {
    const tau = [...clips(project, name)].filter((t) => t.audioSegment?.mediaRefId).sort((a, b) => b.audioSegment!.duration - a.audioSegment!.duration)[0];
    const { mediaRefId, offset, duration, gain, speed } = tau.audioSegment!;
    const words = project.sequenceWordsById.get(mediaRefId!)!.filter((w) => w.startTime > offset && w.startTime < offset + duration);
    const at = words[words.length >> 1].startTime;
    const piece = (from: RefT, to: RefT) => ({ mediaRefId: mediaRefId!, offset: from, duration: to - from, gain, speed, suppressAutoMerge: true });
    project = applyEdits(project, [{ type: "replaceTau", tauId: tau.id, newTaus: [piece(offset, at), piece(at, asRef(offset + duration))] }]);
  }
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" }, stored: structuredClone(project.doc) });
  fetched.mockResolvedValue({ doc: structuredClone(project.doc), project: { name: "fixture" } });
  store.gate.mockReturnValue([]);
  return project;
}

// one row for each command that asks which composition it writes in
it.each<[string, string, string[]]>([
  ["markers --from", "markers", ["p", "--from", heading]],
  ["edit silence", "edit-project", ["silence", "p"]],
  ["fix-run merge-contiguous", "fix-run", ["p", "--ops", "merge-contiguous", "--allow-unproven", "merge-contiguous"]],
  ["lint --fix", "lint-project", ["p", "--fix"]],
  ["patch-word", "patch-word", ["p", "--at", "1", "--donor", "1-2", "--apply"]],
])("%s with no composition named and two to choose from: lists them, exit 2", async (_, file, args) => {
  await twoCompositions();
  await run(file, args);
  expect(exits[0]).toBe(2);
  expect(out()).toMatch(new RegExp(`--comp is required: "fixture" has 2 compositions:\\n  ${COMP}\\n  Other cut`));
  expect(returnGate).not.toHaveBeenCalled(); // it can save a reset (cli/open-live.ts)
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

it("markers lists the first of several, and says so", async () => {
  await twoCompositions();
  await run("markers", ["p"]);
  expect(out()).toContain(`1 marker(s) in "${COMP}" (the first of 2 compositions: --comp names another)`);
}, 90_000);

const MERGES: [string, string, string[]][] = [
  ["edit merge-contiguous", "edit-project", ["merge-contiguous", "p", "--dry-run"]],
  ["lint --fix", "lint-project", ["p", "--fix", "--rule", "tau-contiguous-split", "--dry-run"]],
];

// the composition named is the one edited, all the way to the document a save would write
it.each(MERGES)("%s --comp X changes X and no other composition", async (_, file, args) => {
  const before = await splitClips(COMP, "Other cut");
  await run(file, [...args, "--comp", "other cut"]);
  const after = store.gate.mock.calls[0][1] as Project; // what a save would write
  expect(clips(after, "Other cut")).toHaveLength(clips(before, "Other cut").length - 1);
  expect(after.doc.compositions.find((c) => c.name === COMP)).toEqual(before.doc.compositions.find((c) => c.name === COMP));
}, 90_000);

it.each([...MERGES.map((m) => [...m, false] as const), ...(WHOLE ? [[...MERGES[0], true] as const] : [])])("%s with one composition uses it and says which", async (_, file, args, whole) => {
  if (whole) onFixture(uiEdit());
  const before = await splitClips(COMP);
  await run(file, args);
  expect(out()).toContain(`Composition: "${COMP}"`);
  expect(clips(store.gate.mock.calls[0][1] as Project, COMP)).toHaveLength(clips(before, COMP).length - 1);
}, 90_000);

// lint without --fix asks for no composition, and its exit code is its findings' (lintExit)
it("plain lint still reports on every composition", async () => {
  await splitClips(COMP, "Other cut");
  await run("lint-project", ["p", "--rule", "tau-contiguous-split"]);
  expect(out()).toContain("Run with --fix");
  expect(out()).toContain("[tau-contiguous-split] 2 issue(s)");
  expect(process.exitCode ?? 0).toBe(0); // warnings
  expect(exits).toEqual([]);
}, 90_000);

// fixesWholeProject reaches the fetch, the fix and the re-check
it("lint --fix --rule of a document's own repair takes the whole project: the twins sit in two compositions", async () => {
  await twoCompositions();
  const { project } = (await store.load()) as { project: Project };
  const effect = { id: "twin", type: "com.superpowered.limiter", keyframes: [], isDisabled: false };
  const doc = structuredClone(project.doc);
  for (const c of doc.compositions) c.timeline.superTau.taus.find((t) => t.audioSegment)!.audioSegment!.effects = [structuredClone(effect)] as never;
  store.load.mockResolvedValue({ project: resolveProject(structuredClone(doc)), projectInfo: { name: "fixture" }, stored: doc });
  fetched.mockResolvedValue({ doc, project: { name: "fixture" } });
  store.gate.mockReturnValue([]);
  await run("lint-project", ["p", "--fix", "--rule", "doc-duplicate-id", "--dry-run"]);
  expect(out()).toContain("Re-check of the repaired document (doc-only rules): 0 issue(s)");
  expect(exits).toEqual([]);
}, 90_000);

// what the save refusal and `check` say to run, on a project whose every save is refused
it("lint --fix --save-gate: repairs the whole project's damage in one save that the gate lets by", async () => {
  const p = resolveProject(DAMAGE["two clips of one id"].make());
  store.load.mockResolvedValue({ project: p, projectInfo: { name: "f" }, stored: p.doc });
  store.loaded.mockReturnValue({ doc: p.doc, name: "f", headRef: "a" });
  store.gate.mockImplementation((_: string, now: Project, opts?: SaveGateOptions) => saveGate(p.doc, now.doc, opts).map(problemLine));
  store.save.mockResolvedValue({ headRef: "b" });
  await run("lint-project", ["p", "--fix", "--save-gate", "--dry-run", "--no-sync"]);
  expect(out()).toMatch(/2 problem\(s\) that the save gate finds, 2 of which stop[^]*Repair: 1 clip that shared an id given one of its own[^]*nothing saved; run with --fix to save/);
  expect(store.save).not.toHaveBeenCalled();
  await run("lint-project", ["p", "--fix", "--save-gate", "--no-sync"]);
  expect(exits).toEqual([]);
  const [, saved, opts] = store.save.mock.calls[0] as [string, Project, SaveGateOptions];
  expect(opts).toMatchObject({ oldFindingsOk: true });
  expect(saveGate(saved.doc, saved.doc)).toEqual([]);
  await run("lint-project", ["p", "--save-gate"]);
  expect(exits).toEqual([2]);
}, 90_000);
