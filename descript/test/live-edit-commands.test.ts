/** The dry runs that did not ask the save gate, each run whole against a stand-in store. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), preexisting: vi.fn(), save: vi.fn(), discard: vi.fn() }));
const fetched = vi.hoisted(() => vi.fn());
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
// `lint` fetches the document itself; nothing here may reach the network
vi.mock("../lib/transport/fetch.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/fetch.js")>()), createBackup: fetched }));
vi.stubEnv("FST_CHAIN_DIR", ""); // no real episode's data.toml is read
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: async () => null }));
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));

import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { tierDoc, tierEdit } from "./ui-edit-slice.js";

const argv = process.argv;
let printed: string[];
let exits: unknown[];
const out = () => printed.join("\n");

beforeEach(() => {
  printed = [];
  exits = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  // the first exit ends the command; what its own catch then does is not the command's answer
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
    exits.push(code);
    if (exits.length === 1) throw new Error("ended");
  }) as never);
  for (const f of [...Object.values(store), fetched]) f.mockReset();
  const project = applyEdits(tierEdit(), []);
  const comp = project.doc.compositions.find((c) => c.name === COMP)!;
  comp.timeline.noAudioTrack = { components: [{ type: "markerComponent", id: "m1", text: "Old", tauAnchor: { tauId: comp.timeline.superTau.taus[0].id, location: 0 } }] } as never;
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" } });
  store.preexisting.mockReturnValue([]);
  fetched.mockResolvedValue({ doc: tierEdit().doc, project: { name: "fixture" } });
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

const COMMANDS: [string, string, string[]][] = [
  ["edit", "edit-project.ts", ["create-composition", "p", "--name", "whole", "--dry-run"]],
  ["lint --fix", "lint-project.ts", ["p", "--comp", COMP, "--fix", "--dry-run"]],
  ["markers --from", "markers.ts", ["p", "--comp", COMP.toUpperCase(), "--from", fileURLToPath(new URL("./fixtures/one-heading.md", import.meta.url)), "--dry-run"]],
  ["set-video", "set-video.ts", ["p", "--dry-run"]],
];

let runs = 0;
/** Run a command's file to its end: an exit, or its last line. */
async function run(file: string, args: string[]) {
  const path = fileURLToPath(new URL(`../cli/${file}`, import.meta.url));
  process.argv = ["node", path, ...args];
  // a fresh copy of the command's own file, which runs when imported; what it imports stays loaded
  // (vi.resetModules evaluated all of it again, 2 s a test)
  await import(`${path}?run=${++runs}`);
  await vi.waitFor(() => expect(exits.length > 0 || out().includes("dry run:") || store.save.mock.calls.length > 0).toBe(true), { timeout: 60_000 });
}

it.each(COMMANDS)("%s --dry-run: a save the gate would refuse is exit 1", async (_, file, args) => {
  store.gate.mockReturnValue(["two clips have one id"]);
  await run(file, args);
  expect(out()).toContain("two clips have one id");
  expect(exits[0]).toBe(1);
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

it.each(COMMANDS)("%s --dry-run: a clean one says so and is not", async (_, file, args) => {
  store.gate.mockReturnValue([]);
  await run(file, args);
  expect(out()).toMatch(/clean: [\s\S]*dry run: nothing saved/);
  expect(exits).toEqual([]);
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

it.each(COMMANDS)("%s with --dry-run mistyped saves nothing, and loads nothing", async (_, file, args) => {
  store.gate.mockReturnValue([]);
  await run(file, args.map((a) => (a === "--dry-run" ? "--dry-rnu" : a)));
  expect(store.save).not.toHaveBeenCalled();
  expect(store.load).not.toHaveBeenCalled();
  expect(exits[0]).toBe(2);
  expect(out()).toContain("unknown flag --dry-rnu: did you mean --dry-run?");
}, 90_000);

it.each(COMMANDS.filter(([name]) => name !== "set-video"))("%s --dry-run --force: the save would go past the gate, so not exit 1", async (_, file, args) => {
  store.gate.mockReturnValue(["two clips have one id"]);
  await run(file, [...args, "--force"]);
  expect(out()).toContain("--force saves past them");
  expect(exits).toEqual([]);
}, 90_000);

it.each(["--sequence", "--seq"])("replace-sequence-transcript writes to the sequence %s names, not to the first", async (flag) => {
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => void exits.push(code)) as never); // its one exit is its last line
  await run("replace-sequence-transcript.ts", ["p", fileURLToPath(new URL("./fixtures/one-heading.md", import.meta.url)), flag, "no such sequence"]);
  expect(out()).toContain('no sequence named "no such sequence"');
  expect(exits[0]).toBe(1);
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

/** The fixture with a second composition, so an unnamed one is a guess. */
async function twoCompositions() {
  const { doc } = (await store.load()).project as ReturnType<typeof tierEdit>;
  store.load.mockClear();
  const project = applyEdits(resolveProject({ ...doc, compositions: doc.compositions.filter((c) => c.name === COMP) }), [{ type: "copyComposition", sourceCompositionName: COMP, newName: "Other cut" }]);
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" } });
  fetched.mockResolvedValue({ doc: structuredClone(project.doc), project: { name: "fixture" } });
}

type Project = ReturnType<typeof tierEdit>;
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
    const piece = (from: number, to: number) => ({ mediaRefId: mediaRefId!, offset: from, duration: to - from, gain, speed, suppressAutoMerge: true });
    project = applyEdits(project, [{ type: "replaceTau", tauId: tau.id, newTaus: [piece(offset, at), piece(at, offset + duration)] }]);
  }
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" } });
  fetched.mockResolvedValue({ doc: structuredClone(project.doc), project: { name: "fixture" } });
  store.gate.mockReturnValue([]);
  return project;
}
const heading = fileURLToPath(new URL("./fixtures/one-heading.md", import.meta.url));

it.each<[string, string, string[]]>([
  ["markers --from", "markers.ts", ["p", "--from", heading]],
  ["markers --set-from", "markers.ts", ["p", "--set-from", heading]],
  ...["silence", "remove-fillers", "silence-fillers", "resolve-slivers", "merge-contiguous", "redact-bleeds"].map((op): [string, string, string[]] => [`edit ${op}`, "edit-project.ts", [op, "p"]]),
  ["fix-run merge-contiguous", "fix-run.ts", ["p", "--ops", "merge-contiguous", "--allow-unproven", "merge-contiguous"]],
  ["lint --fix", "lint-project.ts", ["p", "--fix"]],
  ["lint --fix of a composition's rule beside a document's", "lint-project.ts", ["p", "--fix", "--rule", "tau-contiguous-split,doc-duplicate-effect-id"]],
  ["patch-word", "patch-word.ts", ["p", "--at", "1", "--donor", "1-2", "--apply"]],
])("%s with no composition named and two to choose from: lists them, exit 2", async (_, file, args) => {
  await twoCompositions();
  await run(file, args);
  expect(exits[0]).toBe(2);
  expect(out()).toMatch(new RegExp(`--comp is required: "fixture" has 2 compositions:\\n  ${COMP}\\n  Other cut`));
  expect(store.save).not.toHaveBeenCalled();
}, 90_000);

it("markers lists the first of several, and says so", async () => {
  await twoCompositions();
  process.argv = ["node", "markers.ts", "p"];
  await import("../cli/markers.js");
  await vi.waitFor(() => expect(out()).toContain(`1 marker(s) in "${COMP}" (the first of 2 compositions: --comp names another)`), { timeout: 60_000 });
}, 90_000);

it.each(["--comp", "--composition"])("lint %s X --fix leaves the other compositions alone", async (flag) => {
  const doc = tierDoc();
  doc.compositions.push({ ...structuredClone(doc.compositions.find((c) => c.name === COMP)!), id: "other", name: "Other cut" });
  fetched.mockResolvedValue({ doc, project: { name: "fixture" } });
  store.gate.mockReturnValue([]);
  await run("lint-project.ts", ["p", flag, "other cut", "--fix", "--dry-run"]);
  expect(out()).toContain(`Composition: "Other cut" (${doc.compositions.length - 1} other(s) not linted)`);
}, 90_000);

const MERGES: [string, string, string[]][] = [
  ["edit merge-contiguous", "edit-project.ts", ["merge-contiguous", "p", "--dry-run"]],
  ["lint --fix", "lint-project.ts", ["p", "--fix", "--rule", "tau-contiguous-split", "--dry-run"]],
];

it.each(MERGES)("%s --comp X changes X and no other composition", async (_, file, args) => {
  const before = await splitClips(COMP, "Other cut");
  await run(file, [...args, "--comp", "other cut"]);
  const after = store.gate.mock.calls[0][1] as Project; // what a save would write
  expect(clips(after, "Other cut")).toHaveLength(clips(before, "Other cut").length - 1);
  expect(after.doc.compositions.find((c) => c.name === COMP)).toEqual(before.doc.compositions.find((c) => c.name === COMP));
}, 90_000);

it.each(MERGES)("%s with one composition uses it and says which", async (_, file, args) => {
  const before = await splitClips(COMP);
  await run(file, args);
  expect(out()).toContain(`Composition: "${COMP}"`);
  expect(clips(store.gate.mock.calls[0][1] as Project, COMP)).toHaveLength(clips(before, COMP).length - 1);
}, 90_000);

it("plain lint still reports on every composition", async () => {
  await splitClips(COMP, "Other cut");
  process.argv = ["node", "lint-project.ts", "p", "--rule", "tau-contiguous-split"];
  await import("../cli/lint-project.js");
  await vi.waitFor(() => expect(out()).toContain("Run with --fix"), { timeout: 60_000 });
  expect(out()).toContain("[tau-contiguous-split] 2 issue(s)");
  expect(exits).toEqual([]);
}, 90_000);

it("lint --fix --rule of a document's own repair takes the whole project: the twins sit in two compositions", async () => {
  await twoCompositions();
  const { project } = (await store.load()) as { project: Project };
  const effect = { id: "twin", type: "com.superpowered.limiter", keyframes: [], isDisabled: false };
  const doc = structuredClone(project.doc);
  for (const c of doc.compositions) c.timeline.superTau.taus.find((t) => t.audioSegment)!.audioSegment!.effects = [structuredClone(effect)] as never;
  store.load.mockResolvedValue({ project: resolveProject(structuredClone(doc)), projectInfo: { name: "fixture" } });
  fetched.mockResolvedValue({ doc, project: { name: "fixture" } });
  store.gate.mockReturnValue([]);
  await run("lint-project.ts", ["p", "--fix", "--rule", "doc-duplicate-effect-id", "--dry-run"]);
  expect(out()).toContain("Re-check of the repaired document (doc-only rules): 0 issue(s)");
  expect(exits).toEqual([]);
}, 90_000);
