/**
 * transport.ts — Core auth, API client, error classes, and shared constants.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import Database from "better-sqlite3";
import type { ProjectInfo, SparseGraph, Artifact } from "../types.js";

// ─── API errors ──────────────────────────────────────────────────────────────

export class ApiError extends Error {
  status: number;
  constructor(method: string, urlPath: string, status: number, body: unknown) {
    super(`API ${method} ${urlPath} → ${status}: ${JSON.stringify(body).substring(0, 500)}`);
    this.name = "ApiError";
    this.status = status;
  }
}

// ─── API shape assertions ────────────────────────────────────────────────────

export class ApiShapeError extends Error {
  constructor(context: string, field: string, value: unknown) {
    super(`API shape error in ${context}: expected ${field}, got ${typeof value}`);
    this.name = "ApiShapeError";
  }
}

export function assertProjectInfo(data: unknown, context: string): asserts data is ProjectInfo {
  const d = data as Record<string, unknown>;
  if (!d || typeof d !== "object") throw new ApiShapeError(context, "object", data);
  if (typeof d.id !== "string") throw new ApiShapeError(context, "id: string", d.id);
  if (typeof d.name !== "string") throw new ApiShapeError(context, "name: string", d.name);
}

export function assertProjectList(data: unknown, context: string): asserts data is ProjectInfo[] {
  if (!Array.isArray(data)) throw new ApiShapeError(context, "array", data);
  for (let i = 0; i < data.length; i++) {
    const d = data[i] as Record<string, unknown>;
    if (!d || typeof d !== "object") throw new ApiShapeError(context, `[${i}]: object`, d);
    if (typeof d.id !== "string") throw new ApiShapeError(context, `[${i}].id: string`, d.id);
  }
}

export function assertSparseGraph(data: unknown, context: string): asserts data is SparseGraph {
  const d = data as Record<string, unknown>;
  if (!d || typeof d !== "object") throw new ApiShapeError(context, "object", data);
  if (d.snapshot !== undefined) {
    const snap = d.snapshot as Record<string, unknown>;
    if (!snap || typeof snap !== "object") throw new ApiShapeError(context, "snapshot: object", snap);
    if (typeof snap.id !== "string") throw new ApiShapeError(context, "snapshot.id: string", snap.id);
  }
  if (d.commits !== undefined) {
    if (!Array.isArray(d.commits)) throw new ApiShapeError(context, "commits: array", d.commits);
    for (let i = 0; i < d.commits.length; i++) {
      const c = d.commits[i] as Record<string, unknown>;
      if (!c || typeof c !== "object") throw new ApiShapeError(context, `commits[${i}]: object`, c);
      const hasTopLevel = typeof c.ref === "string" && typeof c.delta === "string";
      const g = c.graph as Record<string, unknown> | undefined;
      const hasGraph = g && typeof g === "object" && typeof g.ref === "string" && typeof g.delta === "string";
      if (!hasTopLevel && !hasGraph) {
        throw new ApiShapeError(context, `commits[${i}]: {ref,delta} or {graph:{ref,delta}}`, c);
      }
    }
  }
}

export function assertCommitPostResult(data: unknown, context: string): void {
  // API sometimes returns a plain string (e.g. "OK") instead of {index: number}
  // The calling code already handles this with a typeof result.index check
  if (data == null || typeof data === "string") return;
  if (typeof data !== "object") throw new ApiShapeError(context, "object or string", data);
  const d = data as Record<string, unknown>;
  if (d.index !== undefined && typeof d.index !== "number") {
    throw new ApiShapeError(context, "index: number", d.index);
  }
}

export function assertArtifacts(data: unknown, context: string): asserts data is Artifact[] | { data: Artifact[] } {
  const arr = Array.isArray(data) ? data : (data as Record<string, unknown>)?.data;
  if (!Array.isArray(arr)) throw new ApiShapeError(context, "array or {data: array}", data);
}

// ─── Constants ───────────────────────────────────────────────────────────────

export const API_BASE = "https://api.descript.com/v2";
export const DESCRIPT_DATA = path.join(
  os.homedir(),
  "Library/Application Support/Descript"
);

// ─── Auth ────────────────────────────────────────────────────────────────────

export function getDescriptJWT(): string {
  const password = execSync(
    'security find-generic-password -s "Descript Safe Storage" -a "Descript Key" -w',
    { encoding: "utf-8" }
  ).trim();

  const derivedKey = crypto.pbkdf2Sync(
    password,
    Buffer.from("saltysalt"),
    1003,
    16,
    "sha1"
  );

  const cookiesSrc = path.join(
    DESCRIPT_DATA,
    "Partitions/descript2/Cookies"
  );
  const cookiesDst = path.join("/tmp", `descript-cookies-${process.pid}.sqlite`);
  fs.copyFileSync(cookiesSrc, cookiesDst);

  try {
    const db = new Database(cookiesDst, { readonly: true });
    const row = db
      .prepare(
        "SELECT encrypted_value FROM cookies WHERE name = ? AND host_key = ?"
      )
      .get("stytch_session_jwt", ".descript.com") as { encrypted_value: Buffer } | undefined;
    db.close();

    if (!row) throw new Error("No stytch_session_jwt cookie found");

    const enc = row.encrypted_value.slice(3);
    const iv = Buffer.alloc(16, " ");
    const decipher = crypto.createDecipheriv("aes-128-cbc", derivedKey, iv);
    const decrypted = Buffer.concat([
      decipher.update(enc),
      decipher.final(),
    ]).toString("utf-8");

    const jwtStart = decrypted.indexOf("eyJ");
    if (jwtStart < 0) throw new Error("No JWT found in decrypted cookie");
    const jwt = decrypted.substring(jwtStart);

    const payload = JSON.parse(
      Buffer.from(jwt.split(".")[1], "base64url").toString()
    );
    if (Date.now() > payload.exp * 1000) {
      throw new Error(
        "JWT expired. Open Descript to refresh the session, then retry."
      );
    }

    return jwt;
  } finally {
    try { fs.unlinkSync(cookiesDst); } catch {}
  }
}

/**
 * Re-read JWT from cookie DB if current one has <60s remaining.
 * Call before each API call in long-running operations (batch commits, asset copies).
 * Requires Descript app to be running so it refreshes the cookie periodically.
 * Download URLs are independent (12h signed URL expiry).
 */
export function ensureFreshJwt(currentJwt: string): string {
  const remaining = jwtTimeRemaining(currentJwt);
  if (remaining < 60) {
    console.log(`   JWT has ${remaining}s remaining, refreshing...`);
    const fresh = getDescriptJWT();
    console.log(`   JWT refreshed (${jwtTimeRemaining(fresh)}s remaining)`);
    return fresh;
  }
  return currentJwt;
}

// ─── API ─────────────────────────────────────────────────────────────────────

export async function api<T = unknown>(method: string, urlPath: string, data: unknown, jwt: string): Promise<T> {
  const opts: RequestInit = {
    method,
    headers: {
      Authorization: `Bearer ${jwt}`,
      "X-Auth-Source": "stytch",
      "Content-Type": "application/json",
    },
  };
  if (data) opts.body = JSON.stringify(data);
  const res = await fetch(`${API_BASE}${urlPath}`, opts);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  if (!res.ok) {
    throw new ApiError(method, urlPath, res.status, json);
  }
  return json as T;
}

// ─── Utilities ───────────────────────────────────────────────────────────────

export function parseProjectId(input: string): string | null {
  if (/^[0-9a-f-]{36}$/.test(input)) return input;
  const match = input.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
  if (match) return match[1];
  return null;
}

export function jwtTimeRemaining(jwt: string): number {
  const payload = JSON.parse(
    Buffer.from(jwt.split(".")[1], "base64url").toString()
  );
  return Math.round((payload.exp * 1000 - Date.now()) / 1000);
}

// ─── Drive ───────────────────────────────────────────────────────────────────

let driveIdCache: string | undefined;

/**
 * The Descript drive (workspace) projects are listed from and created in. DESCRIPT_DRIVE_ID
 * wins; otherwise it is asked for once per process (`GET /users/me/drives`). An account with
 * exactly one drive needs no configuration; with several, the error lists them so one can be
 * chosen.
 */
export async function getDriveId(jwt: string): Promise<string> {
  if (driveIdCache) return driveIdCache;
  const fromEnv = process.env.DESCRIPT_DRIVE_ID?.trim();
  if (fromEnv) return (driveIdCache = fromEnv);
  const drives = await api<unknown>("GET", "/users/me/drives", null, jwt);
  if (!Array.isArray(drives)) throw new ApiShapeError("GET /users/me/drives", "array of drives", drives);
  const list = drives.filter((d): d is { id: string; name?: string } => !!d && typeof (d as { id?: unknown }).id === "string");
  if (list.length === 1) return (driveIdCache = list[0].id);
  if (list.length === 0) {
    throw new Error("This Descript account has no drive (GET /users/me/drives returned none). Set DESCRIPT_DRIVE_ID to the drive to use.");
  }
  throw new Error(
    `This Descript account has ${list.length} drives. Set DESCRIPT_DRIVE_ID to one of:\n` +
      list.map((d) => `  ${d.id}  ${d.name ?? ""}`).join("\n"),
  );
}
