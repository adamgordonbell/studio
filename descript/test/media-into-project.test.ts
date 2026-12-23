/**
 * `create-project`, `create-project --into` (and `add-media`, the same code) and `fix-dup-tau-ids`, run
 * whole with the transport replaced. Into an existing project they sent their edits with no save gate
 * and kept nothing of what they changed; a new one was deleted with its uploads for any late failure.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const t = vi.hoisted(() => ({ commit: vi.fn(), fetched: vi.fn(), backup: vi.fn(), created: vi.fn(), api: vi.fn(), blank: vi.fn(), copied: vi.fn() }));
vi.mock("../lib/descript-api.js", async (orig) => ({
  ...(await orig<typeof import("../lib/descript-api.js")>()),
  getDescriptJWT: () => "", jwtTimeRemaining: () => 99, ensureFreshJwt: (j: string) => j, getDriveId: async () => "drive",
  uploadAsset: async () => ({ assetGuid: "asset", artifactGuid: "artifact" }),
  postCommitsInBatches: t.blank,
  editProjectInPlace: t.commit,
  api: t.api,
  copyMediaAssets: t.copied,
}));
vi.mock("../lib/transport/projects.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/projects.js")>()), editProjectInPlace: t.commit }));
vi.mock("../lib/transport/fetch.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/fetch.js")>()), fetchDocument: t.fetched, createBackup: t.created }));
vi.mock("../lib/store/project-store.js", async (orig) => ({ ...(await orig<typeof import("../lib/store/project-store.js")>()), writePreSaveBackup: t.backup }));
vi.mock("../lib/audio-cache-dir.js", async (orig) => ({ ...(await orig<typeof import("../lib/audio-cache-dir.js")>()), seedAudioSlot: () => undefined }));
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });

import type { DescriptDocument, PinScene } from "../lib/types.js";
import { appWouldReject } from "../lib/app-validate.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { backupDoc } from "./fixture-docs.js";
import { tierEdit } from "./ui-edit-slice.js";

const argv = process.argv;
let printed: string[];
let head: DescriptDocument;
const out = () => printed.join("\n");
const hello = { state: "completed", alignment: [["word", "startTime", "endTime"], ["hello", 0.1, 0.4], ["there", 0.5, 0.9]], formatted_text: "Hello, there" };

beforeEach(() => {
  printed = [];
  head = structuredClone(tierEdit().doc);
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  t.commit.mockReset().mockImplementation(async (_: string, e: { editedDoc: DescriptDocument }) => { head = structuredClone(e.editedDoc); return { newHeadRef: "h", newServerIndex: 1 }; });
  t.fetched.mockReset().mockImplementation(async () => ({ doc: structuredClone(head), project: { id: "p", name: "fixture" }, headRef: "h", serverIndex: 1 }));
  t.created.mockReset().mockImplementation(async () => ({ doc: structuredClone(head), project: { id: "p", name: "fixture" }, headRef: "h", serverIndex: 1 }));
  t.api.mockReset().mockImplementation(async (method: string, url: string) => (method === "GET" ? hello : url === "/projects" ? { id: "new", name: "x" } : {}));
  t.blank.mockReset();
  t.copied.mockReset().mockResolvedValue({ copied: 1, failed: 0, total: 1 });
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

  /** `create`: a new project from two files, each one's transcription as given */
  const createFrom = async (...heard: object[]) => {
    const files = heard.map((_, i) => path.join(path.dirname(wav), `file${i}.wav`));
    for (const f of files) if (!fs.existsSync(f)) execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=440:d=2", f]);
    const answers = [...heard], others = t.api.getMockImplementation()!;
    t.api.mockImplementation(async (method: string, url: string) => (method === "GET" ? answers.shift() : others(method, url)));
    t.commit.mockImplementation(async (_: string, e: { editedDoc: DescriptDocument }) => { head = structuredClone(e.editedDoc); return { newHeadRef: "h", newServerIndex: 1 }; });
    process.argv = ["node", "x", "New", ...files];
    const { main } = await import("../cli/create-project.js");
    await main();
  };
  const deleted = () => t.api.mock.calls.some(([method]) => method === "DELETE");

  it("a file with nobody in it leaves the next file's words with that file", async () => {
    await createFrom({ state: "completed", alignment: [] }, hello);
    const own = (name: string) => {
      const ref = head.mediaLibrary.mediaRefs.find((r) => r.displayName === name)!;
      return [ref.voiceover?.metadata?.alignment?.map((w) => w.word), head.transcripts.find((x) => x.transcriptVoiceoverRefId === ref.id)!.timeline.superTau.taus[0].text.string];
    };
    expect(own("file1.wav")).toEqual([["hello", "there"], "Hello, there"]);
    expect(own("file0.wav")).toEqual([undefined, " "]);
    expect(appWouldReject(head)).toEqual([]);
  }, 60_000);

  it("keeps the uploaded files when their transcription fails, and says where they are", async () => {
    await expect(createFrom(hello, { state: "failed", error: "busy" })).rejects.toThrow(/failed: "busy"/);
    expect(deleted()).toBe(false);
    expect(out()).toMatch(/The project is kept, with the files uploaded: https:/);
  }, 60_000);

  it("a finished project stays when it cannot be marked as viewed", async () => {
    const others = t.api.getMockImplementation()!;
    t.api.mockImplementation(async (method: string, url: string) => {
      if (url.endsWith("/view")) throw new Error("503");
      return others(method, url);
    });
    await createFrom(hello, hello);
    expect(deleted()).toBe(false);
    expect(out()).toMatch(/not marked as viewed: 503[\s\S]*Project created/);
  }, 60_000);

  it("deletes a new project that lists no file yet", async () => {
    t.blank.mockRejectedValue(new Error("502"));
    await expect(createFrom(hello)).rejects.toThrow("502");
    expect(deleted()).toBe(true);
  }, 60_000);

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

describe("recordings of another project (--from)", () => {
  const SOURCE = "00000000-0000-4000-8000-000000000001";
  /** From the five minutes of 120, whose two recordings are `kate-5min.wav` and `adam-5min.wav`. */
  const run = async (command: "create-project" | "add-media", ...args: string[]) => {
    const source = await backupDoc("120/120-sequence.debackup");
    t.fetched.mockImplementation(async (_: string, id: string) => ({ doc: structuredClone(id === SOURCE ? source : head), project: { id, name: "episode" }, headRef: "h", serverIndex: 1 }));
    process.argv = ["node", "x", ...args];
    if (command === "create-project") return (await import("../cli/create-project.js")).main();
    await import("../cli/add-media.js");
    await vi.waitFor(() => expect(out()).toMatch(/--- Media added/), { timeout: 30_000 });
  };
  const asked = () => t.api.mock.calls.map(([method, url]) => `${method} ${url}`).filter((x) => !/\/view$|collab|history/.test(x));

  it("create: copies each one's sound, asks for no transcription, and commits once", async () => {
    head = await backupDoc("120/120-blank.debackup");
    await run("create-project", "New", "--from", SOURCE, "--speakers", "K", "kate", "adam");
    expect(t.copied.mock.calls.map(([, , from, refs]) => [from, refs.length, refs[0].displayName])).toEqual([[SOURCE, 1, "kate-5min.wav"], [SOURCE, 1, "adam-5min.wav"]]);
    expect(asked()).toEqual(["POST /projects"]);
    expect(t.commit).toHaveBeenCalledOnce();
    expect(head.compositions.map((c) => c.name)).toEqual(["K and Adam"]);
    expect(appWouldReject(head)).toEqual([]);
    expect(out()).toMatch(/Copying 2 recording\(s\) from "episode"[\s\S]*kate-5min\.wav → speaker "K"[\s\S]*Project created/);
  }, 60_000);

  it("add-media: backs the project up, then commits once", async () => {
    head = await backupDoc("120/120-blank.debackup");
    await run("add-media", "p", "Kate alone", "--from", SOURCE, "kate");
    expect(t.backup).toHaveBeenCalledOnce();
    expect(asked()).toEqual([]);
    expect(t.commit).toHaveBeenCalledOnce();
    expect(head.compositions.map((c) => c.name)).toContain("Kate alone");
  }, 60_000);

  it("a name it cannot place makes no project", async () => {
    await expect(run("create-project", "New", "--from", SOURCE, "nobody")).rejects.toThrow(/no recording is called "nobody"/);
    expect(asked()).toEqual([]);
  }, 60_000);

  it("sound that cannot be copied leaves no project behind", async () => {
    t.copied.mockResolvedValue({ copied: 0, failed: 1, total: 1 });
    await expect(run("create-project", "New", "--from", SOURCE, "kate")).rejects.toThrow(/"kate-5min\.wav" could not be copied/);
    expect(asked().map((x) => x.split(" ")[0])).toEqual(["POST", "DELETE"]);
    expect(t.commit).not.toHaveBeenCalled();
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
