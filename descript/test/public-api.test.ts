/**
 * public-api.test.ts — the official-API client behind `descript export`, with fetch mocked.
 *
 * Nothing here touches the network. The cases are the ones a live run can't safely exercise:
 * the request shape (a wrong field name is a 400 at best, a public publish at worst), every
 * job state on the poll, Retry-After on 429, and the partial→rename download contract.
 */

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createPublicApi,
  downloadToFile,
  getPublicApiToken,
  parseRetryAfter,
  PublicApiError,
  PublishJobError,
  PUBLIC_API_BASE,
  TOKEN_ENV,
  waitForPublish,
  type PublishJob,
} from "../lib/transport/public-api.js";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const noSleep = vi.fn(async (_ms: number) => {});

describe("getPublicApiToken", () => {
  it("names the env var and how to create a token when it is missing", () => {
    expect(() => getPublicApiToken({})).toThrow(TOKEN_ENV);
    expect(() => getPublicApiToken({ [TOKEN_ENV]: "  " })).toThrow(/Settings → API tokens/);
  });
  it("returns the trimmed token", () => {
    expect(getPublicApiToken({ [TOKEN_ENV]: " tok " })).toBe("tok");
  });
});

describe("createPublicApi", () => {
  it("publish POSTs the exact body to /jobs/publish with a Bearer token", async () => {
    const fetch = vi.fn(async () => json({ job_id: "j1", drive_id: "d", project_id: "p", project_url: "u" }, 201));
    const api = createPublicApi({ token: "tok", fetch, sleep: noSleep });
    const req = { project_id: "p", composition_id: "c", media_type: "Video" as const, resolution: "1080p" as const, access_level: "private" as const };
    const out = await api.publish(req);
    expect(out.job_id).toBe("j1");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${PUBLIC_API_BASE}/jobs/publish`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(req);
  });

  it("getJob GETs /jobs/{id} with no body", async () => {
    const fetch = vi.fn(async () => json({ job_id: "j1", job_state: "running" }));
    const api = createPublicApi({ token: "tok", fetch, sleep: noSleep });
    await api.getJob("j1");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${PUBLIC_API_BASE}/jobs/j1`);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("surfaces the API's {error, message} on a non-2xx", async () => {
    const fetch = vi.fn(async () => json({ error: "forbidden", message: "Requested access_level not permitted" }, 403));
    const api = createPublicApi({ token: "tok", fetch, sleep: noSleep });
    const err = await api.publish({ project_id: "p" }).catch((e) => e);
    expect(err).toBeInstanceOf(PublicApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("forbidden");
    expect(err.message).toMatch(/403 forbidden: Requested access_level/);
  });

  it("honours Retry-After on a 429 and then retries the same call", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ error: "rate_limit_exceeded", message: "slow down" }, 429, { "Retry-After": "7" }))
      .mockResolvedValueOnce(json({ job_id: "j1", job_state: "running" }));
    const api = createPublicApi({ token: "tok", fetch, sleep });
    const job = await api.getJob("j1");
    expect(job.job_state).toBe("running");
    expect(sleep).toHaveBeenCalledWith(7000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up after maxRateLimitRetries 429s", async () => {
    const fetch = vi.fn(async () => json({ error: "rate_limit_exceeded", message: "no" }, 429, { "Retry-After": "1" }));
    const api = createPublicApi({ token: "tok", fetch, sleep: noSleep, maxRateLimitRetries: 2 });
    const err = await api.getJob("j1").catch((e) => e);
    expect(err).toBeInstanceOf(PublicApiError);
    expect(err.status).toBe(429);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds or an HTTP date", () => {
    expect(parseRetryAfter("30")).toBe(30);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("garbage")).toBeNull();
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10);
  });
});

describe("waitForPublish", () => {
  const client = (states: PublishJob[]) => {
    const getJob = vi.fn();
    for (const s of states) getJob.mockResolvedValueOnce(s);
    return { client: { base: "", publish: vi.fn(), getJob, fetchRaw: vi.fn() }, getJob };
  };
  const j = (over: Partial<PublishJob>): PublishJob => ({ job_id: "j1", job_type: "publish", job_state: "running", ...over });

  it("polls queued → running → stopped/success with doubling backoff and returns the result", async () => {
    const success = { status: "success" as const, composition_id: "c", share_url: "https://share/x", download_url: "https://dl/x", download_url_expires_at: "2026-09-28T00:00:00Z" };
    const { client: c, getJob } = client([
      j({ job_state: "queued" }),
      j({ job_state: "running", progress: { label: "Exporting composition...", percent: 40 } }),
      j({ job_state: "stopped", result: success }),
    ]);
    const sleep = vi.fn(async (_ms: number) => {});
    const seen: string[] = [];
    const { result } = await waitForPublish(c, "j1", { sleep, onPoll: (job) => seen.push(job.job_state) });
    expect(result).toEqual(success);
    expect(seen).toEqual(["queued", "running", "stopped"]);
    expect(getJob).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((a) => a[0])).toEqual([2000, 4000]);
  });

  it("caps the backoff at maxDelayMs", async () => {
    const states = Array.from({ length: 6 }, () => j({ job_state: "running" }));
    states.push(j({ job_state: "stopped", result: { status: "success", composition_id: "c", share_url: "s" } }));
    const { client: c } = client(states);
    const sleep = vi.fn(async (_ms: number) => {});
    await waitForPublish(c, "j1", { sleep, initialDelayMs: 1000, maxDelayMs: 5000 });
    expect(sleep.mock.calls.map((a) => a[0])).toEqual([1000, 2000, 4000, 5000, 5000, 5000]);
  });

  it("throws the job's error_message on a failed render", async () => {
    const { client: c } = client([j({ job_state: "stopped", result: { status: "error", error_message: "Export failed during render" } })]);
    const err = await waitForPublish(c, "j1", { sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(PublishJobError);
    expect(err.message).toBe("publish failed: Export failed during render");
  });

  it("throws when the job was cancelled or stopped without a result", async () => {
    const { client: a } = client([j({ job_state: "cancelled" })]);
    await expect(waitForPublish(a, "j1", { sleep: noSleep })).rejects.toThrow(/cancelled/);
    const { client: b } = client([j({ job_state: "stopped" })]);
    await expect(waitForPublish(b, "j1", { sleep: noSleep })).rejects.toThrow(/no result/);
  });

  it("times out while the job is still running, saying it continues server-side", async () => {
    const { client: c } = client([j({ job_state: "running" }), j({ job_state: "running", progress: { label: "x", share_url: "https://share/p" } })]);
    let t = 0;
    const now = () => t;
    const sleep = vi.fn(async (ms: number) => {
      t += ms;
    });
    // poll 1 at t=0 → sleep 2000 → poll 2 at t=2000 ≥ timeout: give up, quoting the progress share_url
    const err = await waitForPublish(c, "j1", { sleep, now, timeoutMs: 2000 }).catch((e) => e);
    expect(err).toBeInstanceOf(PublishJobError);
    expect(err.message).toMatch(/still running/);
    expect(err.message).toMatch(/https:\/\/share\/p/);
  });
});

describe("downloadToFile", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "public-api-dl-"));
  const withBody = (bytes: string, headers: Record<string, string> = { "content-type": "video/mp4" }, status = 200) =>
    new Response(bytes, { status, headers });
  const clientFor = (res: Response | (() => Response)) => ({
    base: "",
    publish: vi.fn(),
    getJob: vi.fn(),
    fetchRaw: vi.fn(async () => (typeof res === "function" ? res() : res)),
  });

  it("writes <out>.partial and renames it on completion, reporting bytes + content type", async () => {
    const dir = tmp();
    const out = path.join(dir, "cut.mp4");
    const r = await downloadToFile(clientFor(withBody("hello mp4")), "https://dl/x", out);
    expect(r).toEqual({ path: out, bytes: 9, contentType: "video/mp4" });
    expect(fs.readFileSync(out, "utf-8")).toBe("hello mp4");
    expect(fs.existsSync(`${out}.partial`)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lets finalName pick the destination from the Content-Type", async () => {
    const dir = tmp();
    const out = path.join(dir, "cut.m4a");
    const r = await downloadToFile(clientFor(withBody("mp3!", { "content-type": "audio/mpeg" })), "https://dl/x", out, {
      finalName: (ct) => (ct === "audio/mpeg" ? path.join(dir, "cut.mp3") : out),
    });
    expect(r.path).toBe(path.join(dir, "cut.mp3"));
    expect(fs.existsSync(r.path)).toBe(true);
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(`${out}.partial`)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leaves nothing behind when the signed URL answers non-2xx", async () => {
    const dir = tmp();
    const out = path.join(dir, "cut.mp4");
    const err = await downloadToFile(clientFor(withBody("expired", {}, 403)), "https://dl/x", out).catch((e) => e);
    expect(err).toBeInstanceOf(PublicApiError);
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("removes the partial when the body stream fails midway", async () => {
    const dir = tmp();
    const out = path.join(dir, "cut.mp4");
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("half"));
        ctrl.error(new Error("connection reset"));
      },
    });
    const res = new Response(body, { status: 200, headers: { "content-type": "video/mp4" } });
    await expect(downloadToFile(clientFor(res), "https://dl/x", out)).rejects.toThrow(/connection reset/);
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
