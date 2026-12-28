/**
 * `replace-media` and `rename-voices`, each run whole against a stand-in store: they used to post
 * their change to the API themselves, with no save gate and no backup of what they replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), preexisting: vi.fn(), save: vi.fn(), loaded: vi.fn(), discard: vi.fn() }));
const api = vi.hoisted(() => ({ upload: vi.fn(), commit: vi.fn() }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return store; } }));
vi.mock("../lib/descript-api.js", async (orig) => ({ ...(await orig<typeof import("../lib/descript-api.js")>()), uploadAsset: api.upload, editProjectInPlace: api.commit, ensureFreshJwt: (j: string) => j }));
vi.mock("../lib/audio/audio-length.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-length.js")>()),
  probeAudioLength: (p: string) => ({ path: p, sampleRate: 48000, bitDepth: 24, sampleCount: 48000, durationSec: 1, channels: 1, codec: "pcm" }),
}));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: async () => ({ reset: false }) }));
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });

import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, ResolvedProject, ResolvedTrack } from "../lib/types.js";
import { tierEdit } from "./ui-edit-slice.js";
import { ourCommands } from "./our-files.js";

const wav = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "media-gate-")), "clean.wav");
fs.writeFileSync(wav, "x");
const argv = process.argv;
let printed: string[];
let exits: unknown[];
let doc: DescriptDocument;
const out = () => printed.join("\n");

beforeEach(() => {
  printed = [];
  exits = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
    exits.push(code);
    if (exits.length === 1) throw new Error("ended");
  }) as never);
  for (const f of [...Object.values(store), ...Object.values(api)]) f.mockReset();
  const project = applyEdits(tierEdit(), []);
  doc = structuredClone(project.doc);
  store.load.mockResolvedValue({ project, projectInfo: { name: "fixture" } });
  store.preexisting.mockReturnValue([]);
  store.gate.mockReturnValue([]);
  api.upload.mockResolvedValue({ assetGuid: "new-asset", artifactGuid: "a" });
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

const COMMANDS = ourCommands("cli/replace-media.ts", "cli/rename-voices.ts");
async function run(name: string, args: string[]) {
  process.argv = ["node", COMMANDS.path(name), ...args];
  await COMMANDS.load(name);
  await vi.waitFor(() => expect(exits.length > 0 || /dry run: nothing saved|Media replaced|voice\(s\) renamed/.test(out())).toBe(true), { timeout: 30_000 });
}
const saved = () => (store.save.mock.calls[0][1] as ResolvedProject).doc;

const ARGS: [string, () => string[]][] = [
  ["replace-media", () => ["p", tierEdit().tracks[0].scene.name!, wav, "--current", wav]],
  ["rename-voices", () => ["p", `${doc.voices![0].name}:Somebody`]],
];

describe.each(ARGS)("%s", (name, args) => {
  it("refused by the gate: exit 1, nothing uploaded or saved", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    await run(name, args());
    expect(out()).toMatch(/two clips have one id[\s\S]*Not saved: the save gate failed/);
    expect(exits[0]).toBe(1);
    expect(store.save).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("--dry-run asks the gate and saves nothing", async () => {
    await run(name, [...args(), "--dry-run"]);
    expect(store.gate).toHaveBeenCalledOnce();
    expect(out()).toContain("dry run: nothing saved");
    expect(store.save).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("saves through the store, which backs up first", async () => {
    await run(name, args());
    expect(store.save).toHaveBeenCalledExactlyOnceWith("p", expect.anything(), { force: false, oldFindingsOk: true });
    expect(api.commit).not.toHaveBeenCalled();
  });

  it("--force goes past the gate", async () => {
    store.gate.mockReturnValue(["two clips have one id"]);
    await run(name, [...args(), "--force"]);
    expect(store.load).toHaveBeenCalledWith("p", { force: true });
    expect(store.save).toHaveBeenCalledExactlyOnceWith("p", expect.anything(), { force: true, oldFindingsOk: true });
  });
});

it("replace-media changes the asset the recording plays, and nothing else", async () => {
  await run(...([ARGS[0][0], ARGS[0][1]()] as const));
  const want = structuredClone(doc);
  const ref = want.mediaLibrary.mediaRefs.find((r) => r.id === tierEdit().tracks[0].mediaRef.id)! as unknown as Record<string, unknown> & { asset?: { guid: string } };
  Object.assign(ref, { assetGuid: "new-asset", assetLocalId: "new-asset", displayName: "clean.wav" });
  if (ref.guid !== undefined) ref.guid = "new-asset";
  if (ref.asset) ref.asset.guid = "new-asset";
  expect(saved()).toEqual(want);
});

it("rename-voices changes the name, and nothing else", async () => {
  await run(...([ARGS[1][0], ARGS[1][1]()] as const));
  const want = structuredClone(doc);
  want.voices![0].name = "Somebody";
  expect(saved()).toEqual(want);
});

describe("the track replace-media is pointed at", () => {
  const track = (name: string, asset: string, ref: string) => ({ scene: { name }, mediaRef: { id: ref, assetGuid: asset } }) as unknown as ResolvedTrack;
  const two = [track("Ann", "aaaaaaaa-1", "11111111-1"), track("Ann", "bbbbbbbb-1", "22222222-1"), track("Bob", "cccccccc-1", "33333333-1")];
  it.each([["Bob", 2], ["bbbbbbbb", 1], ["11111111-1", 0]])("%s", async (selector, i) => {
    const { findTrack } = await import("../cli/replace-media.js");
    expect(findTrack(two, selector)).toBe(two[i]);
  });
  it.each([["Ann", /Two tracks are "Ann".*aaaaaaaa.*bbbbbbbb/], ["bbbb", /not found/]])("refuses %s", async (selector, why) => {
    const { findTrack } = await import("../cli/replace-media.js");
    expect(() => findTrack(two, selector)).toThrow(why);
  });
});
