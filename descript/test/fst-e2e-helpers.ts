/**
 * fst-e2e-helpers.ts — reads shared by the offline FST specs (browser and API-only).
 *
 * Everything here goes through the server's HTTP API, the same reads the client makes; no
 * page needed. The server is the per-worker offline fixture (fst-offline-server.ts).
 */

import type { APIRequestContext } from "@playwright/test";
import { expect } from "./fst-offline-server.js";
import * as INV from "./fst-edit-invariants.js";

export const COMP = "ui-edit-fixture";
// An edit's relint + in-memory persist settle in seconds offline; give polls generous room.
export const SETTLE = 90_000;

/** A /lint row as the server sends it: an open finding, or a resolved record with its revert verdict. */
export type LintIssue = INV.LintRow & { resolved?: boolean; resolvedOp?: string; entryId?: string; revert?: { ok: boolean; reason?: string } };
/** A /history entry (newest first). */
export type HistEntry = { at: string; op: string; kind?: string; entryId?: string; revert?: { ok: boolean; reason?: string } };

export async function getLintRows(req: APIRequestContext): Promise<INV.LintRow[]> {
  const r = await req.get(`/lint?comp=${COMP}`, { timeout: SETTLE }); // a relint runs ~13s; can queue behind a write
  expect(r.ok()).toBeTruthy();
  const d = await r.json();
  // resolved-log rows are records of past fixes, not open problems — the tests
  // themselves generate them (every edit + drain-undo), so drop them here.
  return (d.issues as LintIssue[]).filter((i) => !i.resolved).map((i) => ({
    rule: i.rule,
    category: i.category,
    compTime: i.compTime ?? null,
    srcStart: i.srcStart,
    redact: i.redact,
    speaker: i.speaker,
    text: i.text,
    mutes: i.mutes,
  }));
}
/** tau-cut-sound rows with a mute on offer (the Redact button). */
export const redactOthers = (rows: INV.LintRow[]) => rows.filter((r) => r.rule === "tau-cut-sound" && r.redact);
export const freeFillers = (rows: INV.LintRow[]) => rows.filter((r) => r.rule === "tau-filler" && r.category === "free");

// Eventually-consistent: wait for the DURABLE barrier (?settled=1 — apply + relint +
// the background Descript persist) so assertions and the afterEach drain see the
// backend state, not just the in-memory head the UI refreshes from.
export type EditState = { undo: number; avail: { undo: boolean; redo: boolean }; last: unknown };
export async function editState(req: APIRequestContext): Promise<EditState> {
  // SETTLE, not the 20s default actionTimeout: `?settled=1` is the DURABLE barrier and waits on
  // the background Descript persist, which has been measured at 26.6s on this fixture — so the
  // default guaranteed a timeout on whichever test happened to draw a slow persist, which is why
  // a different test failed each run.
  const r = await req.get(`/edit-state?settled=1`, { timeout: SETTLE });
  return (await r.json()) as EditState;
}
