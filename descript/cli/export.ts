#!/usr/bin/env tsx
/**
 * export.ts — render a composition with Descript's OWN renderer and download the file.
 *
 *   descript export <project> --comp <name> [--audio] [--res 1080p] [--out <file>] [--dry-run]
 *
 * WHY. Descript is the edit layer: every cut lives in the project, and the export is what
 * the prep + Studio layers read (docs/design-principles.md, "Upstream of the script"). Only
 * Descript's renderer knows its fades, effects, and layouts, so the export has to come from
 * Descript — and the one way to get that without the desktop app is the official API's
 * PUBLISH job: it renders server-side, creates a share page, and hands back a time-limited
 * signed download URL. This command drives that and nothing else. An offline cut from
 * the composition's clip list remains the fallback.
 *
 * What it does, in order:
 *   1. Resolves <project> like every other command (full id/URL, or a 6+ char id prefix or
 *      name fragment via `resolveProjectId`) and reads the document READ-ONLY to find the
 *      composition: --comp by exact name, else a unique case-insensitive substring; without
 *      --comp the project must have exactly one composition. Ambiguity lists the names and stops.
 *   2. Builds the request: POST https://descriptapi.com/v1/jobs/publish
 *        { project_id, composition_id, media_type: "Video" | "Audio", resolution, access_level: "private" }
 *      access_level is ALWAYS "private" — there is no flag to change it. A composition with no
 *      video (or --audio) publishes as Audio, and resolution is omitted for audio.
 *   3. --dry-run prints that request (token masked) and the output path, and exits WITHOUT
 *      touching the official API. Use it before the first real run on a project.
 *   4. Otherwise: needs DESCRIPT_API_TOKEN (a personal token from Descript Settings → API
 *      tokens; the error explains). Publishes, polls GET /jobs/{id} with backoff (2s→15s,
 *      Retry-After honoured on 429) until it stops or --timeout (default 30m) passes, streams
 *      download_url to `<out>.partial`, renames on completion, then prints the share URL, the
 *      download link's expiry, the file, and its ffprobe duration against the composition's.
 *
 * Output: --out <file>, else `<composition name>.mp4` (video) or `.m4a` (audio) in the current
 * directory, extension corrected from the response Content-Type when no --out was given.
 * An existing file is never overwritten — name the next one (`full4.mp4`).
 *
 * Things to know:
 *   - Publish is a snapshot of the composition as it is NOW. Run it after the last edit.
 *   - A private share page is created (or, on republish of the same composition + media type,
 *     the previous one is overwritten in place — the share URL stays the same).
 *   - The official API is a separate service with its own token, rate limits, and beta status;
 *     the job keeps running server-side if this command is interrupted.
 *   - `descript seams <project> --comp <name> --video <out>` is the staleness check afterwards.
 *
 * Flags: --comp <name> · --audio · --res 480p|720p|1080p|1440p|4K (default 1080p) · --out <file>
 *        · --dry-run · --timeout 30m · --force (read a document that fails structural validation)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { cname, soleComposition } from "../lib/pick-comp.js";
import { fmtCompTime, parseDurationMs } from "../lib/seams.js";
import { checkDuration, probeVideo, type VideoProbe } from "../lib/seam-visual.js";
import {
  createPublicApi,
  downloadToFile,
  getPublicApiToken,
  PUBLIC_API_BASE,
  RESOLUTIONS,
  TOKEN_ENV,
  waitForPublish,
  type FetchLike,
  type MediaType,
  type PublicApiClient,
  type PublishJob,
  type PublishRequest,
  type Resolution,
} from "../lib/transport/public-api.js";
import type { ResolvedComposition } from "../lib/types.js";

const USAGE =
  "Usage: descript export <project> [--comp <name>] [--audio] [--res 1080p] [--out <file>] [--dry-run] [--timeout 30m] [--force]\n" +
  "  --comp defaults to the project's only composition; required when there are several.\n" +
  "  --dry-run prints the publish request and exits without calling the official API.";

// ─── Pure pieces (tested) ────────────────────────────────────────────────────

export interface ExportArgs {
  compName?: string;
  audio: boolean;
  resolution: Resolution;
  out?: string;
  dryRun: boolean;
  timeoutMs: number;
}

/** What the export needs to know about its target — filled from the document, read-only. */
export interface ExportTarget {
  projectId: string;
  projectName: string;
  compId: string;
  compName: string;
  /** Composition.isVideo; undefined means "unknown", treated as video */
  isVideo: boolean | undefined;
  /** composition's rendered duration, seconds */
  durationS: number;
}

/**
 * The composition to export. Exact name, else a UNIQUE case-insensitive substring (two
 * substring hits refuse — this publishes, so never guess); no name → the sole composition.
 */
export function pickExportComp(comps: ResolvedComposition[], name: string | undefined, projectName: string): ResolvedComposition {
  if (!name) return soleComposition(comps, projectName);
  const exact = comps.find((c) => cname(c) === name) ?? comps.find((c) => cname(c).toLowerCase() === name.toLowerCase());
  if (exact) return exact;
  const hits = comps.filter((c) => cname(c).toLowerCase().includes(name.toLowerCase()));
  if (hits.length === 1) return hits[0];
  const names = comps.map((c) => `  ${cname(c)}`).join("\n");
  throw new Error(
    hits.length === 0
      ? `Composition "${name}" not found in "${projectName}". Compositions:\n${names}`
      : `--comp "${name}" is ambiguous — ${hits.length} compositions match:\n${hits.map((c) => `  ${cname(c)}`).join("\n")}`,
  );
}

export function targetOf(projectId: string, projectName: string, comp: ResolvedComposition): ExportTarget {
  return {
    projectId,
    projectName,
    compId: comp.composition.id,
    compName: cname(comp),
    isVideo: comp.composition.isVideo,
    durationS: comp.duration,
  };
}

export function mediaTypeFor(target: ExportTarget, args: Pick<ExportArgs, "audio">): MediaType {
  return args.audio || target.isVideo === false ? "Audio" : "Video";
}

/** The exact body sent to POST /jobs/publish. access_level is pinned to "private". */
export function buildPublishRequest(target: ExportTarget, args: Pick<ExportArgs, "audio" | "resolution">): PublishRequest {
  const media_type = mediaTypeFor(target, args);
  return {
    project_id: target.projectId,
    composition_id: target.compId,
    media_type,
    ...(media_type === "Video" ? { resolution: args.resolution } : {}),
    access_level: "private",
  };
}

/** Filesystem-safe version of a composition name (keeps spaces, drops path/shell hazards). */
export function safeFileStem(name: string): string {
  const s = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return s || "export";
}

const EXT_FOR_TYPE: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/aac": ".aac",
};

/** Default output: `<comp>.mp4` / `<comp>.m4a` in cwd. */
export function defaultOutPath(target: ExportTarget, mediaType: MediaType, cwd: string): string {
  return path.join(cwd, `${safeFileStem(target.compName)}${mediaType === "Video" ? ".mp4" : ".m4a"}`);
}

/** When the user gave no --out, let the response Content-Type fix the extension (Descript may
 *  hand an audio publish back as mp3, say). An explicit --out is respected verbatim. */
export function finalOutPath(defaultPath: string, userOut: string | undefined, contentType: string | null): string {
  if (userOut) return userOut;
  const mime = contentType?.split(";")[0].trim().toLowerCase();
  const ext = mime ? EXT_FOR_TYPE[mime] : undefined;
  if (!ext || path.extname(defaultPath).toLowerCase() === ext) return defaultPath;
  return defaultPath.slice(0, -path.extname(defaultPath).length) + ext;
}

export function renderDryRun(req: PublishRequest, outPath: string, tokenSet: boolean): string {
  return [
    "DRY RUN — nothing sent. The publish request would be:",
    "",
    `  POST ${PUBLIC_API_BASE}/jobs/publish`,
    `  Authorization: Bearer $${TOKEN_ENV}  (${tokenSet ? "set" : "NOT SET — see `descript help export`"})`,
    "  Content-Type: application/json",
    "",
    ...JSON.stringify(req, null, 2)
      .split("\n")
      .map((l) => `  ${l}`),
    "",
    `  then poll GET ${PUBLIC_API_BASE}/jobs/{job_id} and download result.download_url → ${outPath}`,
  ].join("\n");
}

// ─── The run (network via injected client; tested with a fake) ───────────────

export interface ExportIO {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: FetchLike;
  /** a ready client (tests); otherwise built from the token + fetch */
  client?: PublicApiClient;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** ffprobe; null disables the duration report (tests) */
  probe?: ((file: string) => Promise<VideoProbe>) | null;
}

export interface ExportOutcome {
  dryRun: boolean;
  request: PublishRequest;
  shareUrl?: string;
  downloadUrlExpiresAt?: string;
  outPath?: string;
  bytes?: number;
  jobId?: string;
}

export async function runExport(target: ExportTarget, args: ExportArgs, io: ExportIO = {}): Promise<ExportOutcome> {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const log = io.log ?? ((l: string) => console.log(l));
  const req = buildPublishRequest(target, args);
  const mediaType = req.media_type!;
  const defaultPath = defaultOutPath(target, mediaType, cwd);
  const plannedOut = args.out ? path.resolve(cwd, args.out) : defaultPath;

  if (target.isVideo === false && !args.audio) {
    log(`   "${target.compName}" has no video — publishing as Audio (resolution ignored)`);
  }

  if (args.dryRun) {
    log(renderDryRun(req, plannedOut, Boolean(env[TOKEN_ENV]?.trim())));
    return { dryRun: true, request: req };
  }

  // Refuse to clobber: the previous export may be what Studio's head.mp4 points at.
  if (fs.existsSync(plannedOut)) {
    throw new Error(`${plannedOut} already exists — pass --out <new file> (exports are never overwritten).`);
  }

  const client =
    io.client ?? createPublicApi({ token: getPublicApiToken(env), fetch: io.fetch, sleep: io.sleep });

  log(`2. Publishing "${target.compName}" as ${mediaType}${req.resolution ? ` ${req.resolution}` : ""} (access: private)...`);
  const accepted = await client.publish(req);
  log(`   job ${accepted.job_id}  (${accepted.project_url})`);

  log("3. Rendering (Descript, server-side)...");
  let lastLine = "";
  const { result } = await waitForPublish(client, accepted.job_id, {
    timeoutMs: args.timeoutMs,
    sleep: io.sleep,
    now: io.now,
    onPoll: (job: PublishJob) => {
      const p = job.progress;
      const line = p ? `   ${job.job_state}: ${p.label}${p.percent != null ? ` ${p.percent}%` : ""}` : `   ${job.job_state}`;
      if (line !== lastLine) {
        log(line);
        lastLine = line;
      }
    },
  });

  if (!result.download_url) {
    throw new Error(
      `publish succeeded (share page ${result.share_url}) but the job carries no download_url — ` +
        `the API says the link is present only when signing succeeded. Re-run (a republish reuses the share URL), ` +
        `or download from the share page.`,
    );
  }

  log("4. Downloading...");
  const dl = await downloadToFile(client, result.download_url, plannedOut, {
    finalName: (ct) => finalOutPath(defaultPath, args.out ? plannedOut : undefined, ct),
  });
  log(`   ${dl.bytes.toLocaleString()} bytes${dl.contentType ? ` (${dl.contentType})` : ""} → ${dl.path}`);

  const probe = io.probe === undefined ? probeVideo : io.probe;
  if (probe) {
    try {
      const pr = await probe(dl.path);
      const check = checkDuration(pr, target.durationS);
      const frames = check.deltaFrames === null ? "" : ` = ${check.deltaFrames.toFixed(1)} frames`;
      const cmp = `export ${fmtCompTime(check.exportS * 1000)} vs composition ${fmtCompTime(check.compS * 1000)} (Δ ${check.deltaS >= 0 ? "+" : "−"}${Math.abs(check.deltaS).toFixed(3)}s${frames})`;
      log(check.ok ? `   ✓ duration matches: ${cmp}` : `   ✗ duration mismatch: ${cmp} — the render may be of a different edit`);
    } catch (e) {
      log(`   (ffprobe unavailable: ${(e as Error).message.split("\n")[0]})`);
    }
  }

  log("");
  log(`Share (private): ${result.share_url}`);
  if (result.download_url_expires_at) log(`Download link expires: ${result.download_url_expires_at}`);
  log(`File: ${dl.path}`);
  return {
    dryRun: false,
    request: req,
    shareUrl: result.share_url,
    downloadUrlExpiresAt: result.download_url_expires_at,
    outPath: dl.path,
    bytes: dl.bytes,
    jobId: accepted.job_id,
  };
}

// ─── CLI glue ────────────────────────────────────────────────────────────────

/** `--timeout`: `30m`, `2h`, `90s`, `1:30` (the seams duration forms) — minutes-scale renders need `m`. */
export function parseTimeoutMs(input: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs)$/.exec(input.trim().toLowerCase());
  if (m) return Math.round(Number(m[1]) * (m[2].startsWith("h") ? 3_600_000 : 60_000));
  return parseDurationMs(input);
}

export function parseExportArgs(argv: string[]): { project: string; args: ExportArgs; force: boolean } {
  const { positional, options } = parseArgs(argv, ["comp", "composition", "res", "resolution", "out", "timeout"]);
  if (positional.length === 0) throw new Error(USAGE);
  const res = (options.res ?? options.resolution ?? "1080p") as Resolution;
  if (!RESOLUTIONS.includes(res)) throw new Error(`--res must be one of ${RESOLUTIONS.join(", ")} (got "${res}")`);
  const known = new Set(["comp", "composition", "res", "resolution", "out", "timeout", "audio", "dry-run", "force"]);
  const unknown = Object.keys(options).filter((k) => !known.has(k));
  if (unknown.length > 0) throw new Error(`Unknown flag(s): ${unknown.map((k) => `--${k}`).join(", ")}\n${USAGE}`);
  return {
    project: positional[0],
    force: options.force === "true",
    args: {
      compName: options.comp ?? options.composition,
      audio: options.audio === "true",
      resolution: res,
      out: options.out,
      dryRun: options["dry-run"] === "true",
      timeoutMs: options.timeout ? parseTimeoutMs(options.timeout) : 30 * 60_000,
    },
  };
}

async function main(): Promise<void> {
  const { project, args, force } = parseExportArgs(process.argv.slice(2));
  const { jwt, projectId } = await resolveProjectId(project);
  const backup = await createBackup(jwt, projectId, { force });
  const resolved = resolveProject(backup.doc);
  const comp = pickExportComp(resolved.compositions, args.compName, backup.project.name);
  const target = targetOf(projectId, backup.project.name, comp);
  console.log(`   Composition "${target.compName}" (${target.compId})  ${fmtCompTime(target.durationS * 1000)}`);
  await runExport(target, args);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
