/**
 * The four commands that write a composition's cut for the video side, run on a narrated episode with the
 * Descript connection and the download replaced: each recording gets the cuts of its own source.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepLines, syncEdits } from "../cli/sync-edits.js";
import { CUT, GUEST, HOST, NARRATOR, clipsOf, compOf, narrated } from "./edit-table-fixtures.js";
import { ourCommands } from "./our-files.js";
import type { DescriptDocument } from "../lib/types.js";

const live = vi.hoisted(() => ({ doc: undefined as unknown }));
vi.mock("../lib/descript-api.js", async (original) => ({
  ...(await original<object>()),
  getDescriptJWT: () => "jwt",
  jwtTimeRemaining: () => 300,
  fetchLiveHead: async () => ({ headRef: "head-2" }),
  fetchDocument: async () => ({ doc: structuredClone(live.doc), project: { name: "episode" }, headRef: "head-2" }),
}));
vi.mock("../lib/download-tracks.js", async (original) => ({
  ...(await original<object>()),
  downloadTracks: async ({ tracks, trackFilter, outDir }: { tracks: { name: string; mediaRef: { assetGuid: string } }[]; trackFilter: Map<string, string>; outDir: string }) => {
    fs.mkdirSync(outDir, { recursive: true });
    return {
      tracks: tracks.filter((t) => trackFilter.has(t.name)).map((t) => {
        const localFile = trackFilter.get(t.name)!;
        fs.writeFileSync(path.join(outDir, localFile), t.name);
        return { descriptName: t.name, localFile, localPath: path.join(outDir, localFile), assetGuid: t.mediaRef.assetGuid };
      }),
    };
  },
}));

const TALK = ["5000-10000 # at 5000", "15000-20000 # at 13000", "0-5000 # at 18000"];
const NARRATION = ["0-5000 # at 0", "10000-13000 # at 10000", "5000-10000 # at 23000", "15000-20000 # at 28000"];

let dir: string, argv: string[];
const cut = (file: string) => keepLines(fs.readFileSync(path.join(dir, file), "utf-8"));
const doc = () => live.doc as DescriptDocument;
const commands = ourCommands("cli/export-edits.ts", "cli/pull-take.ts", "cli/sync-motion.ts");
/** Run a command as the shell would, and wait for its last file. */
const run = async (cli: string, args: string[], done: () => void) => {
  process.argv = ["node", commands.path(cli), ...args];
  await commands.load(cli);
  await vi.waitFor(done, { timeout: 5000 });
};
const record = (...tracks: [string, string][]) =>
  fs.writeFileSync(path.join(dir, "project.yaml"), [
    "descript:", "  projectId: p", '  projectName: "episode"', `  compositionName: "${compOf(doc()).name}"`, `  compositionId: ${CUT}`, "  tracks:",
    ...tracks.flatMap(([name, guid]) => [`    - name: ${name}`, `      file: ${name}.mp4`, `      assetGuid: ${guid}`]), "",
  ].join("\n"));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cuts-"));
  argv = process.argv;
  const d = narrated();
  for (const r of d.mediaLibrary.mediaRefs) if ([HOST, GUEST, NARRATOR].includes(r.id)) r.assetGuid = `guid-${r.id}`;
  live.doc = d;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true });
});

describe("a composition of an interview and a narration", () => {
  it("export-edits writes each track the cuts of its own source", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await run("export-edits", ["00000000-0000-0000-0000-000000000000", compOf(doc()).name!, "--out", dir], () => cut("project.yaml"));
    expect([cut("Host.edits.msm"), cut("Guest.edits.msm"), cut("Narration.edits.msm")]).toEqual([TALK, TALK, NARRATION]);
  });

  it("sync-edits brings an edit of one source into that source's recordings, and moves the others", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    record(["Host", `guid-${HOST}`], ["Narration", `guid-${NARRATOR}`]);
    expect(await syncEdits(dir)).toBe(0);
    expect([cut("Host.edits.msm"), cut("Narration.edits.msm")]).toEqual([TALK, NARRATION]);
    expect(fs.existsSync(path.join(dir, "Guest.edits.msm"))).toBe(false);
    clipsOf(doc())[0].audioSegment!.duration = 4;
    fs.writeFileSync(path.join(dir, "project.yaml"), fs.readFileSync(path.join(dir, "project.yaml"), "utf-8").replace("head-2", "head-1"));
    expect(await syncEdits(dir)).toBe(0);
    expect(cut("Narration.edits.msm")[0]).toBe("0-4000 # at 0");
    expect(cut("Host.edits.msm")[0]).toBe("5000-10000 # at 4000");
  });

  it("sync-edits names a source the project has no recording of, and leaves a track that no longer plays", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    record(["Host", `guid-${HOST}`], ["Old take", "guid-old"]);
    expect(await syncEdits(dir)).toBe(0);
    expect(cut("Host.edits.msm")).toEqual(TALK);
    expect(warn.mock.calls.flat().join("\n")).toMatch(/no longer plays Old take[^]*"seq-narration" also plays, 18.0 s in 4 pieces/);
  });

  it("sync-motion does the same for a project of the old layout", async () => {
    record(["Host", `guid-${HOST}`], ["Narration", `guid-${NARRATOR}`]);
    await run("sync-motion", [dir], () => cut("Narration.edits.msm"));
    expect([cut("Host.edits.msm"), cut("Narration.edits.msm")]).toEqual([TALK, NARRATION]);
  });

  it("pull writes each recording its own cuts and words, and the script everything the composition says", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await run("pull-take", [dir, "ep", "00000000-0000-0000-0000-000000000000", compOf(doc()).name!, "Host", "Narration:narrator"], () => cut("ep.md"));
    expect([cut("media/ep/Host.edits.msm"), cut("media/ep/Narration.edits.msm")]).toEqual([TALK, NARRATION]);
    const words = (file: string) => (JSON.parse(fs.readFileSync(path.join(dir, "media/ep", file), "utf-8")) as { data: { text: string }[] }).data.map((w) => w.text.trim());
    expect(words("head.words.json").slice(0, 2)).toEqual(["Alpha", "bravo,"]);
    expect(words("narrator.words.json").slice(0, 2)).toEqual(["Uniform", "victor,"]);
    const script = fs.readFileSync(path.join(dir, "ep.md"), "utf-8");
    const said = (s: string) => s.toLowerCase().match(/[a-z]+/g) ?? [];
    const body = script.split("\n").filter((l) => !l.startsWith("VIDEO ")).join(" ");
    expect(said(body)).toEqual(said(clipsOf(doc()).map((t) => t.text.string).join(" ")));
    expect(script).toContain("VIDEO narrator ep/narrator edits=ep/Narration.edits.msm");
  });
});
