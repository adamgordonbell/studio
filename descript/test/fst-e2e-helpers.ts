/**
 * fst-e2e-helpers.ts — reads shared by the offline FST suites: the same ones the client makes.
 *
 * The server is a browser spec's per-worker one (fst-offline-server.ts) or a node test's, in its own
 * process (fst-app.ts).
 */

import type { Page, Request } from "@playwright/test";
import type { BodyPath, RouteBody } from "../lib/fst/routes.js";
import * as INV from "./fst-edit-invariants.js";

export interface ApiReply {
  ok(): boolean;
  status(): number;
  text(): Promise<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each caller names the reply it expects
  json(): Promise<any>;
}
/** Asks a server: Playwright's `request`, or a node test's own. */
export interface Api {
  get(url: string, o?: { timeout?: number }): Promise<ApiReply>;
  post(url: string, o?: PostOptions & { data?: unknown }): Promise<ApiReply>;
}
interface PostOptions { timeout?: number; headers?: Record<string, string> }

/** Post a route's body, of the type the page and the server share (lib/fst/routes.ts). An edit is the page's unless
 *  its `maker` is given. */
export const postBody = <P extends BodyPath>(req: Api, path: P, body: RouteBody<P>, o: PostOptions = {}): Promise<ApiReply> =>
  req.post(path, { ...o, data: /^\/(edit\/|undo$|redo$)/.test(path) ? { maker: "editor", ...(body as object) } : body });
const goesTo = (r: Request, path: string): boolean => new URL(r.url()).pathname === path;
/** The body of a request the page made to `path`, of that same type; one to anywhere else fails. */
export function sentBody<P extends BodyPath>(r: Request, path: P): RouteBody<P> {
  if (!goesTo(r, path)) throw new Error(`the page posted to ${new URL(r.url()).pathname}, not ${path}`);
  return r.postDataJSON() as RouteBody<P>;
}
/** The body of the page's next request to `path`. */
export const nextBody = <P extends BodyPath>(page: Page, path: P): Promise<RouteBody<P>> => page.waitForRequest((r) => goesTo(r, path)).then((r) => sentBody(r, path));

export const COMP = "ui-edit-fixture";
/** The offline server's project, by id. */
export const PROJECT = "offline-fixture";
// An edit's relint + in-memory persist settle in seconds offline; give polls generous room.
export const SETTLE = 90_000;

/** A /lint row as the server sends it: an open finding, or a resolved record with its revert verdict. */
export type LintIssue = INV.LintRow & { resolved?: boolean; resolvedOp?: string; entryId?: string; revert?: { ok: boolean; reason?: string } };
/** A /history entry (newest first). */
export type HistEntry = { at: string; op: string; kind?: string; entryId?: string; revert?: { ok: boolean; reason?: string } };

export async function getLintRows(req: Api): Promise<INV.LintRow[]> {
  const r = await req.get(`/lint?comp=${COMP}`, { timeout: SETTLE }); // a relint runs ~13s; can queue behind a write
  if (!r.ok()) throw new Error(`/lint: ${r.status()} ${await r.text()}`);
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
export async function editState(req: Api): Promise<EditState> {
  // SETTLE, not the 20s default actionTimeout: `?settled=1` is the DURABLE barrier and waits on
  // the background Descript persist, which has been measured at 26.6s on this fixture — so the
  // default guaranteed a timeout on whichever test happened to draw a slow persist, which is why
  // a different test failed each run.
  const r = await req.get(`/edit-state?settled=1`, { timeout: SETTLE });
  return (await r.json()) as EditState;
}
