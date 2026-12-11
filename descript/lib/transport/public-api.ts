/**
 * public-api.ts — a small client for Descript's OFFICIAL API (https://descriptapi.com/v1).
 *
 * This is a different service from what the rest of lib/transport speaks. transport.ts talks
 * to the app's internal API (api.descript.com/v2) with a stytch JWT scraped from the desktop
 * app; this file talks to the documented partner API with a personal API token the user
 * creates in Descript. The two auths never mix: nothing here imports transport.ts, and
 * nothing there imports this. Only the export path uses it (publish → poll → download), because
 * the official API is the one way to make Descript render a composition server-side.
 *
 * Confirmed against the OpenAPI spec (https://help.descript.com/developers/openapi.json, v1.2):
 *   auth        Authorization: Bearer <token>; token = Settings → API tokens → Create token
 *               (Drive-scoped, shown once).
 *   publish     POST /jobs/publish {project_id, composition_id?, media_type? Video|Audio,
 *               resolution? 480p|720p|1080p|1440p|4K (Video only), access_level?
 *               public|unlisted|drive|private, callback_url?} → 201 {job_id, drive_id,
 *               drive_name, project_id, project_url}. additionalProperties: false.
 *   job         GET /jobs/{job_id} → {job_state: queued|running|stopped|cancelled,
 *               progress?: {label, percent?, share_url?}, result?} — result only when stopped:
 *               {status: "success", composition_id, share_url, media_type, download_url?,
 *                download_url_expires_at?} | {status: "error", error_message}.
 *               download_url is "present when the job completed successfully AND signing
 *               succeeded" — so a success without a download_url is a real case.
 *   errors      {error, message}; 429 carries Retry-After (seconds) — the docs say to use it
 *               rather than a fixed delay.
 *
 * `fetch` is injectable so every path is testable without the network.
 */

import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadStudioEnv } from "../env.js";

export const PUBLIC_API_BASE = "https://descriptapi.com/v1";
export const TOKEN_ENV = "DESCRIPT_API_TOKEN";

export type MediaType = "Video" | "Audio";
export type Resolution = "480p" | "720p" | "1080p" | "1440p" | "4K";
export const RESOLUTIONS: readonly Resolution[] = ["480p", "720p", "1080p", "1440p", "4K"];
export type AccessLevel = "public" | "unlisted" | "drive" | "private";
export type JobState = "queued" | "running" | "stopped" | "cancelled";

export interface PublishRequest {
  project_id: string;
  composition_id?: string;
  media_type?: MediaType;
  resolution?: Resolution;
  access_level?: AccessLevel;
  callback_url?: string;
}

export interface PublishAccepted {
  job_id: string;
  drive_id: string;
  drive_name?: string | null;
  project_id: string;
  project_url: string;
}

export interface JobProgress {
  label: string;
  percent?: number;
  last_update_at?: string;
  composition_id?: string;
  share_url?: string;
}

export interface PublishSuccess {
  status: "success";
  composition_id: string;
  share_url: string;
  media_type?: MediaType;
  download_url?: string;
  download_url_expires_at?: string;
}

export interface PublishFailure {
  status: "error";
  error_message: string;
}

export interface PublishJob {
  job_id: string;
  job_type?: string;
  job_state: JobState;
  created_at?: string;
  stopped_at?: string;
  project_id?: string;
  project_url?: string;
  progress?: JobProgress;
  result?: PublishSuccess | PublishFailure;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export class PublicApiError extends Error {
  status: number;
  /** the API's `error` code (e.g. unauthorized, forbidden, not_found, invalid_input, rate_limit_exceeded) */
  code: string | undefined;
  constructor(method: string, urlPath: string, status: number, body: unknown) {
    const b = (body ?? {}) as { error?: unknown; message?: unknown };
    const detail =
      typeof b.message === "string" ? b.message : typeof body === "string" ? body : JSON.stringify(body ?? "");
    const code = typeof b.error === "string" ? b.error : undefined;
    super(`Descript API ${method} ${urlPath} → ${status}${code ? ` ${code}` : ""}: ${detail.substring(0, 500)}`);
    this.name = "PublicApiError";
    this.status = status;
    this.code = code;
  }
}

export class PublishJobError extends Error {
  job: PublishJob;
  constructor(message: string, job: PublishJob) {
    super(message);
    this.name = "PublishJobError";
    this.job = job;
  }
}

// ─── Auth ────────────────────────────────────────────────────────────────────

export const TOKEN_HELP =
  `${TOKEN_ENV} is not set. The export command uses Descript's official API, which needs a personal API token:\n` +
  `  1. In the Descript app open Settings → API tokens (sidebar) → Create token.\n` +
  `  2. Name it, pick the Drive the project lives in (tokens are Drive-scoped), Create token.\n` +
  `  3. Copy it now — Descript shows it once — and add it to ~/.config/studio/.env (or the\n` +
  `     project's .env, or export it in your shell):\n` +
  `       ${TOKEN_ENV}=…\n` +
  `  Docs: https://help.descript.com/developers (Getting started → Create an API token).`;

/** The token from the environment, or a clear error saying how to make one. */
export function getPublicApiToken(env: NodeJS.ProcessEnv = process.env): string {
  if (env === process.env) loadStudioEnv();
  const t = env[TOKEN_ENV]?.trim();
  if (!t) throw new Error(TOKEN_HELP);
  return t;
}

// ─── Client ──────────────────────────────────────────────────────────────────

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PublicApiOptions {
  token: string;
  base?: string;
  fetch?: FetchLike;
  /** sleep used when a 429 asks us to wait (tests inject a no-op) */
  sleep?: (ms: number) => Promise<void>;
  /** how many 429s to absorb on ONE call before giving up */
  maxRateLimitRetries?: number;
}

export interface PublicApiClient {
  readonly base: string;
  publish(req: PublishRequest): Promise<PublishAccepted>;
  getJob(jobId: string): Promise<PublishJob>;
  /** GET an arbitrary URL (the signed download_url) with no auth header — it's pre-signed. */
  fetchRaw(url: string): Promise<Response>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Seconds from a Retry-After header (integer seconds or an HTTP date), or null. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const s = Number(value);
  if (Number.isFinite(s)) return Math.max(0, s);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, (at - now) / 1000);
}

export function createPublicApi(opts: PublicApiOptions): PublicApiClient {
  const base = (opts.base ?? PUBLIC_API_BASE).replace(/\/+$/, "");
  const doFetch: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  const sleep = opts.sleep ?? defaultSleep;
  const maxRetries = opts.maxRateLimitRetries ?? 5;

  async function call<T>(method: "GET" | "POST", urlPath: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const init: RequestInit = {
        method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await doFetch(`${base}${urlPath}`, init);
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      if (res.status === 429 && attempt < maxRetries) {
        const waitS = parseRetryAfter(res.headers.get("Retry-After")) ?? 5 * 2 ** attempt;
        await sleep(waitS * 1000);
        continue;
      }
      if (!res.ok) throw new PublicApiError(method, urlPath, res.status, json);
      return json as T;
    }
  }

  return {
    base,
    publish: (req) => call<PublishAccepted>("POST", "/jobs/publish", req),
    getJob: (jobId) => call<PublishJob>("GET", `/jobs/${encodeURIComponent(jobId)}`),
    fetchRaw: (url) => doFetch(url),
  };
}

// ─── Polling ─────────────────────────────────────────────────────────────────

export interface WaitOptions {
  /** give up after this long (default 30 min — a long 4K render can take a while) */
  timeoutMs?: number;
  /** first poll delay; doubles each idle poll up to maxDelayMs */
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** called on every poll with the latest job (progress lines etc.) */
  onPoll?: (job: PublishJob) => void;
}

/**
 * Poll GET /jobs/{id} until job_state is stopped/cancelled. Returns the SUCCESS result;
 * throws PublishJobError on result.status "error", on cancellation, on a stopped job with no
 * result, and on timeout. Backoff: 2s, 4s, 8s, … capped at maxDelayMs (15s) — a render is
 * minutes long, so there's no point hammering.
 */
export async function waitForPublish(client: PublicApiClient, jobId: string, o: WaitOptions = {}): Promise<{ job: PublishJob; result: PublishSuccess }> {
  const timeoutMs = o.timeoutMs ?? 30 * 60_000;
  const sleep = o.sleep ?? defaultSleep;
  const now = o.now ?? Date.now;
  const maxDelay = o.maxDelayMs ?? 15_000;
  let delay = o.initialDelayMs ?? 2_000;
  const start = now();
  let last: PublishJob | undefined;

  for (;;) {
    const job = await client.getJob(jobId);
    last = job;
    o.onPoll?.(job);
    if (job.job_state === "stopped") {
      const r = job.result;
      if (!r) throw new PublishJobError(`publish job ${jobId} stopped with no result`, job);
      if (r.status === "error") throw new PublishJobError(`publish failed: ${r.error_message}`, job);
      if (r.status !== "success") throw new PublishJobError(`publish job ${jobId} stopped with unknown result status ${JSON.stringify((r as { status?: unknown }).status)}`, job);
      return { job, result: r };
    }
    if (job.job_state === "cancelled") throw new PublishJobError(`publish job ${jobId} was cancelled`, job);
    if (now() - start >= timeoutMs) {
      throw new PublishJobError(
        `publish job ${jobId} still ${job.job_state} after ${Math.round(timeoutMs / 60_000)} min — it keeps running server-side; ` +
          `check it later with GET /jobs/${jobId}` + (job.progress?.share_url ? ` or at ${job.progress.share_url}` : ""),
        last,
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 2, maxDelay);
  }
}

// ─── Download ────────────────────────────────────────────────────────────────

export interface DownloadResult {
  /** where the file landed (the final name, after the rename) */
  path: string;
  bytes: number;
  contentType: string | null;
}

/**
 * Stream a (pre-signed) URL to `outPath`, writing `<outPath>.partial` first and renaming only
 * when the body has fully arrived — a killed download never leaves a plausible-looking file.
 * `finalName(contentType)` may rename the destination once the response headers are known
 * (e.g. the audio publish turned out to be an mp3). The partial is removed on any failure.
 */
export async function downloadToFile(
  client: PublicApiClient,
  url: string,
  outPath: string,
  opts: { finalName?: (contentType: string | null) => string } = {},
): Promise<DownloadResult> {
  const partial = `${outPath}.partial`;
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  let res: Response;
  try {
    res = await client.fetchRaw(url);
    if (!res.ok || !res.body) {
      throw new PublicApiError("GET", "<download_url>", res.status, await res.text().catch(() => ""));
    }
    const contentType = res.headers.get("content-type");
    const finalPath = opts.finalName ? opts.finalName(contentType) : outPath;
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), fs.createWriteStream(partial));
    const bytes = fs.statSync(partial).size;
    if (bytes === 0) throw new Error("download produced an empty file");
    fs.renameSync(partial, finalPath);
    return { path: finalPath, bytes, contentType };
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
}
