/**
 * `create-project --into` (and `add-media`, the same code) and `fix-dup-tau-ids`, run whole with
 * the transport replaced: both sent their edits to an existing project with no save gate, and
 * nothing kept of what they changed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const t = vi.hoisted(() => ({ commit: vi.fn(), fetched: vi.fn(), backup: vi.fn(), created: vi.fn() }));
vi.mock("../lib/descript-api.js", async (orig) => ({
  ...(await orig<typeof import("../lib/descript-api.js")>()),
  getDescriptJWT: () => "", jwtTimeRemaining: () => 99, ensureFreshJwt: (j: string) => j, getDriveId: async () => "drive",
  uploadAsset: async () => ({ assetGuid: "asset", artifactGuid: "artifact" }),
  postCommitsInBatches: async () => undefined,
  editProjectInPlace: t.commit,
  api: async (method: string, url: string) => {
    if (method === "GET") return { state: "completed", alignment: [["word", "startTime", "endTime"], ["hello", 0.1, 0.4], ["there", 0.5, 0.9]], formatted_text: "Hello there" };
    if (url === "/projects") return { id: "new", name: "x" };
    return {};
  },
}));
vi.mock("../lib/transport/projects.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/projects.js")>()), editProjectInPlace: t.commit }));
vi.mock("../lib/transport/fetch.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/fetch.js")>()), fetchDocument: t.fetched, createBackup: t.created }));
vi.mock("../lib/store/project-store.js", async (orig) => ({ ...(await orig<typeof import("../lib/store/project-store.js")>()), writePreSaveBackup: t.backup }));
vi.mock("../lib/audio-cache-dir.js", async (orig) => ({ ...(await orig<typeof import("../lib/audio-cache-dir.js")>()), seedAudioSlot: () => undefined }));
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });

import type { DescriptDocument, PinScene } from "../lib/types.js";
import { appWouldReject } from "../lib/app-validate.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { tierEdit } from "./ui-edit-slice.js";

const argv = process.argv;
let printed: string[];
let head: DescriptDocument;
const out = () => printed.join("\n");

beforeEach(() => {
  printed = [];
  head = structuredClone(tierEdit().doc);
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  t.commit.mockReset().mockImplementation(async (_: string, e: { editedDoc: DescriptDocument }) => { head = structuredClone(e.editedDoc); return { newHeadRef: "h", newServerIndex: 1 }; });
  t.fetched.mockReset().mockImplementation(async () => ({ doc: structuredClone(head), project: { id: "p", name: "fixture" }, headRef: "h", serverIndex: 1 }));
  t.created.mockReset().mockImplementation(async () => ({ doc: structuredClone(head), project: { id: "p", name: "fixture" }, headRef: "h", serverIndex: 1 }));
  t.backup.mockReset().mockResolvedValue("a-file.debackup");
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

describe.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("create-project --into [needs ffmpeg]", () => {
  const wav = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "into-")), "narration.wav");
  const run = async () => {
    if (!fs.existsSync(wav)) execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=440:d=2", wav]);
    process.argv = ["node", "x", "Narration", "--into", "p", wav];
    const { main } = await import("../cli/create-project.js");
    await main();
  };

  it("backs the project up, then commits the three steps, each one the gate passes", async () => {
    // a problem the project already had stops none of them
    head.compositions[0].timeline.superTau.taus[0].defaultSpeaker = { speakerId: "nobody" };
    const before = structuredClone(head);
    const problems = appWouldReject(before);
    expect(problems.length).toBeGreaterThan(0);
    await run();
    expect(t.backup).toHaveBeenCalledExactlyOnceWith(before, expect.objectContaining({ name: "fixture" }));
    expect(t.backup.mock.invocationCallOrder[0]).toBeLessThan(t.commit.mock.invocationCallOrder[0]);
    expect(t.commit).toHaveBeenCalledTimes(3);
    expect(head.compositions.map((c) => c.name)).toContain("Narration");
    expect(appWouldReject(head).filter((p) => !problems.includes(p))).toEqual([]);
  }, 60_000);

  it("sends nothing the gate refuses", async () => {
    // the uploaded file comes back with the id of a recording the project has
    const id = head.mediaLibrary.mediaRefs[0].id;
    vi.spyOn(crypto, "randomUUID").mockReturnValue(id as ReturnType<typeof crypto.randomUUID>);
    await expect(run()).rejects.toThrow(/the save gate refused the media refs, which was not sent:/);
    expect(t.commit).not.toHaveBeenCalled();
    expect(out()).toContain("the backup above is the project before any of them");
  }, 60_000);
});

it("fix-dup-tau-ids repairs through the save gate", async () => {
  const comp = head.compositions.find((c) => c.name === COMP)!;
  const first = comp.timeline.superTau.taus[0].id;
  const layer = structuredClone({ ...comp, id: "layer", name: "layer", type: "pin" }) as unknown as PinScene;
  layer.timeline = { id: "lt", superTau: { ...layer.timeline.superTau, id: "ls", taus: [{ ...layer.timeline.superTau.taus[0], text: { string: " ", attributes: [] }, audioSegment: undefined, id: first }] } } as never;
  head.pinScenes = [layer];
  process.argv = ["node", fileURLToPath(new URL("../cli/fix-dup-tau-ids.ts", import.meta.url)), "p", "--force"];
  await import("../cli/fix-dup-tau-ids.js");
  await vi.waitFor(() => expect(out()).toMatch(/Repair complete|Fatal/), { timeout: 30_000 });
  expect(out()).toContain("Repair complete");
  expect(t.commit).toHaveBeenCalledOnce();
  expect(head.pinScenes[0].timeline.superTau.taus[0].id).not.toBe(first);
}, 60_000);
