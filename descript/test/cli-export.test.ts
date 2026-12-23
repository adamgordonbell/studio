/**
 * cli-export.test.ts — `descript export` (cli/export.ts) without Descript: composition pick,
 * the request it builds (access_level pinned private), output naming, and `runExport` against
 * a fake official-API client — dry-run and missing-token must make NO request at all.
 */

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPublishRequest,
  defaultOutPath,
  finalOutPath,
  parseExportArgs,
  parseTimeoutMs,
  pickExportComp,
  runExport,
  safeFileStem,
  targetOf,
  type ExportArgs,
  type ExportTarget,
} from "../cli/export.js";
import { TOKEN_ENV, type PublicApiClient, type PublishJob } from "../lib/transport/public-api.js";
import type { ResolvedComposition } from "../lib/types.js";

const comp = (id: string, name: string, over: { isVideo?: boolean; duration?: number } = {}): ResolvedComposition =>
  ({ composition: { id, name, isVideo: over.isVideo }, taus: [{}], duration: over.duration ?? 60 }) as unknown as ResolvedComposition;

const full3 = comp("aaaaaaaa-0000-4000-8000-000000000001", "full3", { isVideo: true, duration: 612.4 });
const full3Alt = comp("aaaaaaaa-0000-4000-8000-000000000002", "full3 alt take", { isVideo: true });
const podcast = comp("aaaaaaaa-0000-4000-8000-000000000003", "Episode cut", { isVideo: false });

const target: ExportTarget = targetOf("aaaaaaaa-0000-4000-8000-0000000000ff", "Pocket guide 01", full3);
const baseArgs: ExportArgs = { audio: false, resolution: "1080p", dryRun: false, timeoutMs: 60_000 };

/** The exit code and what was printed, for a call that ends the process. */
function exitOf(call: () => unknown): string {
  const printed = vi.spyOn(console, "error").mockImplementation(() => {});
  const exit = vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}: ${printed.mock.calls.join("\n")}`); });
  try {
    call();
    return "no exit";
  } catch (e) {
    return (e as Error).message;
  } finally {
    printed.mockRestore();
    exit.mockRestore();
  }
}

describe("pickExportComp", () => {
  it("exact name wins even when it is a prefix of another", () => {
    expect(pickExportComp([full3, full3Alt], "full3", "p")).toBe(full3);
    expect(pickExportComp([full3, full3Alt], "FULL3", "p")).toBe(full3);
  });
  it("a unique substring resolves; an ambiguous one refuses and lists", () => {
    expect(pickExportComp([full3, full3Alt, podcast], "episode", "p")).toBe(podcast);
    expect(exitOf(() => pickExportComp([full3, full3Alt], "full", "p"))).toMatch(/^exit 2: composition "full" is ambiguous: 2 match:[\s\S]*full3[\s\S]*full3 alt take/);
  });
  it("a missing name lists the compositions", () => {
    expect(exitOf(() => pickExportComp([full3, podcast], "nope", "Pocket"))).toMatch(/^exit 2: composition "nope" not found[\s\S]*full3[\s\S]*Episode cut/);
  });
  it("no --comp: the sole composition, else refuse", () => {
    expect(pickExportComp([podcast], undefined, "p")).toBe(podcast);
    expect(exitOf(() => pickExportComp([full3, podcast], undefined, "p"))).toMatch(/^exit 2: --comp is required[\s\S]*full3[\s\S]*Episode cut/);
  });
});

describe("buildPublishRequest", () => {
  it("video: full uuid composition id, resolution, and access_level private", () => {
    expect(buildPublishRequest(target, baseArgs)).toEqual({
      project_id: "aaaaaaaa-0000-4000-8000-0000000000ff",
      composition_id: "aaaaaaaa-0000-4000-8000-000000000001",
      media_type: "Video",
      resolution: "1080p",
      access_level: "private",
    });
  });
  it("--audio drops resolution and publishes Audio", () => {
    const r = buildPublishRequest(target, { ...baseArgs, audio: true });
    expect(r.media_type).toBe("Audio");
    expect(r).not.toHaveProperty("resolution");
    expect(r.access_level).toBe("private");
  });
  it("an audio-only composition publishes as Audio without --audio (the API 422s explicit Video)", () => {
    const r = buildPublishRequest(targetOf("p", "n", podcast), baseArgs);
    expect(r.media_type).toBe("Audio");
    expect(r).not.toHaveProperty("resolution");
  });
  it("never carries any access level but private", () => {
    for (const a of [baseArgs, { ...baseArgs, audio: true }]) expect(buildPublishRequest(target, a).access_level).toBe("private");
  });
});

describe("output naming", () => {
  it("defaults to <comp>.mp4 / .m4a in cwd, sanitised", () => {
    expect(defaultOutPath(target, "Video", "/work")).toBe("/work/full3.mp4");
    expect(defaultOutPath(target, "Audio", "/work")).toBe("/work/full3.m4a");
    expect(safeFileStem("draft2: the/cut?")).toBe("draft2- the-cut-");
    expect(safeFileStem("   ")).toBe("export");
  });
  it("the Content-Type fixes the default extension but never an explicit --out", () => {
    expect(finalOutPath("/w/full3.m4a", undefined, "audio/mpeg")).toBe("/w/full3.mp3");
    expect(finalOutPath("/w/full3.mp4", undefined, "video/mp4; charset=binary")).toBe("/w/full3.mp4");
    expect(finalOutPath("/w/full3.mp4", undefined, "application/octet-stream")).toBe("/w/full3.mp4");
    expect(finalOutPath("/w/full3.m4a", "/w/mine.m4a", "audio/mpeg")).toBe("/w/mine.m4a");
  });
});

describe("parseExportArgs", () => {
  it("reads the flags", () => {
    const r = parseExportArgs(["pocket", "--comp", "full3", "--audio", "--res", "720p", "--out", "x.mp4", "--dry-run", "--timeout", "45m"]);
    expect(r.project).toBe("pocket");
    expect(r.args).toEqual({ compName: "full3", audio: true, resolution: "720p", out: path.resolve("x.mp4"), dryRun: true, timeoutMs: 45 * 60_000 });
  });
  it("defaults: 1080p, 30 min, not dry-run", () => {
    const r = parseExportArgs(["pocket"]);
    expect(r.args).toMatchObject({ resolution: "1080p", timeoutMs: 30 * 60_000, dryRun: false, audio: false });
  });
  it("rejects a bad resolution, an unknown flag, and no project", () => {
    expect(() => parseExportArgs(["p", "--res", "1080"])).toThrow(/--res must be one of/);
    expect(() => parseExportArgs(["p", "--public"])).toThrow(/unknown flag --public/);
    expect(() => parseExportArgs([])).toThrow(/Usage/);
  });
  it("parseTimeoutMs takes m/h and the seams forms", () => {
    expect(parseTimeoutMs("30m")).toBe(1_800_000);
    expect(parseTimeoutMs("1h")).toBe(3_600_000);
    expect(parseTimeoutMs("90s")).toBe(90_000);
    expect(parseTimeoutMs("1:30")).toBe(90_000);
  });
});

describe("runExport", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cli-export-"));
  const logs = () => {
    const lines: string[] = [];
    return { lines, log: (l: string) => lines.push(l) };
  };

  it("--dry-run prints the request and makes no HTTP call, even without a token", async () => {
    const fetch = vi.fn();
    const { lines, log } = logs();
    const out = await runExport(target, { ...baseArgs, dryRun: true }, { env: {}, cwd: "/work", fetch, log, probe: null });
    expect(out.dryRun).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    const text = lines.join("\n");
    expect(text).toMatch(/POST https:\/\/descriptapi\.com\/v1\/jobs\/publish/);
    expect(text).toMatch(/"access_level": "private"/);
    expect(text).toMatch(/"composition_id": "aaaaaaaa-0000-4000-8000-000000000001"/);
    expect(text).toMatch(/NOT SET/);
    expect(text).toMatch(/→ \/work\/full3\.mp4/);
  });

  it("without a token it explains how to create one and makes no request", async () => {
    const fetch = vi.fn();
    const dir = tmp();
    await expect(runExport(target, baseArgs, { env: {}, cwd: dir, fetch, log: () => {}, probe: null })).rejects.toThrow(TOKEN_ENV);
    expect(fetch).not.toHaveBeenCalled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fakeClient = (jobs: PublishJob[], body = "MP4BYTES", contentType = "video/mp4") => {
    const getJob = vi.fn();
    for (const j of jobs) getJob.mockResolvedValueOnce(j);
    const client: PublicApiClient = {
      base: "https://descriptapi.com/v1",
      publish: vi.fn(async () => ({ job_id: "job-1", drive_id: "d", project_id: target.projectId, project_url: "https://web.descript.com/p" })),
      getJob,
      fetchRaw: vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": contentType } })),
    };
    return client;
  };
  const stopped = (over: Partial<PublishJob["result"]> = {}): PublishJob => ({
    job_id: "job-1",
    job_type: "publish",
    job_state: "stopped",
    result: {
      status: "success",
      composition_id: target.compId,
      share_url: "https://share.descript.com/view/abc",
      download_url: "https://storage/signed.mp4",
      download_url_expires_at: "2026-09-28T01:00:00Z",
      ...over,
    } as PublishJob["result"],
  });

  it("publishes, polls to success, downloads to <comp>.mp4 via .partial, and reports the share URL + expiry", async () => {
    const dir = tmp();
    const client = fakeClient([{ job_id: "job-1", job_state: "running", progress: { label: "Exporting composition...", percent: 50 } }, stopped()]);
    const { lines, log } = logs();
    const out = await runExport(target, baseArgs, { env: { [TOKEN_ENV]: "tok" }, cwd: dir, client, sleep: async () => {}, log, probe: null });
    expect(client.publish).toHaveBeenCalledWith(buildPublishRequest(target, baseArgs));
    expect(client.fetchRaw).toHaveBeenCalledWith("https://storage/signed.mp4");
    expect(out.outPath).toBe(path.join(dir, "full3.mp4"));
    expect(fs.readFileSync(out.outPath!, "utf-8")).toBe("MP4BYTES");
    expect(fs.readdirSync(dir)).toEqual(["full3.mp4"]); // no .partial left behind
    expect(out.shareUrl).toBe("https://share.descript.com/view/abc");
    expect(out.downloadUrlExpiresAt).toBe("2026-09-28T01:00:00Z");
    const text = lines.join("\n");
    expect(text).toMatch(/Exporting composition\.\.\. 50%/);
    expect(text).toMatch(/Share \(private\): https:\/\/share\.descript\.com\/view\/abc/);
    expect(text).toMatch(/expires: 2026-09-28T01:00:00Z/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("an audio publish that comes back as mpeg lands as <comp>.mp3 when no --out was given", async () => {
    const dir = tmp();
    const client = fakeClient([stopped({ media_type: "Audio" })], "ID3...", "audio/mpeg");
    const out = await runExport(target, { ...baseArgs, audio: true }, { env: { [TOKEN_ENV]: "tok" }, cwd: dir, client, sleep: async () => {}, log: () => {}, probe: null });
    expect(out.outPath).toBe(path.join(dir, "full3.mp3"));
    expect(fs.readdirSync(dir)).toEqual(["full3.mp3"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a failed render surfaces the job's error and downloads nothing", async () => {
    const dir = tmp();
    const client = fakeClient([{ job_id: "job-1", job_state: "stopped", result: { status: "error", error_message: "Export failed during render" } }]);
    await expect(runExport(target, baseArgs, { env: { [TOKEN_ENV]: "tok" }, cwd: dir, client, sleep: async () => {}, log: () => {}, probe: null })).rejects.toThrow(
      /publish failed: Export failed during render/,
    );
    expect(client.fetchRaw).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a success with no download_url stops with the share URL instead of a silent empty file", async () => {
    const dir = tmp();
    const client = fakeClient([stopped({ download_url: undefined, download_url_expires_at: undefined })]);
    const err: Error = await runExport(target, baseArgs, { env: { [TOKEN_ENV]: "tok" }, cwd: dir, client, sleep: async () => {}, log: () => {}, probe: null }).then(
      () => new Error("did not throw"),
      (e: Error) => e,
    );
    expect(err.message).toMatch(/no download_url/);
    expect(err.message).toMatch(/share\.descript\.com\/view\/abc/);
    expect(client.fetchRaw).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to overwrite an existing output before publishing anything", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "full3.mp4"), "old export");
    const client = fakeClient([stopped()]);
    await expect(runExport(target, baseArgs, { env: { [TOKEN_ENV]: "tok" }, cwd: dir, client, log: () => {}, probe: null })).rejects.toThrow(/already exists/);
    expect(client.publish).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir, "full3.mp4"), "utf-8")).toBe("old export");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("--out is honoured verbatim (relative to cwd)", async () => {
    const dir = tmp();
    const client = fakeClient([stopped()]);
    const out = await runExport(target, { ...baseArgs, out: "cut/full4.mp4" }, { env: { [TOKEN_ENV]: "tok" }, cwd: dir, client, sleep: async () => {}, log: () => {}, probe: null });
    expect(out.outPath).toBe(path.join(dir, "cut/full4.mp4"));
    expect(fs.existsSync(out.outPath!)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
