/**
 * refusal.ts — what the FST server answers when it does not do what it was asked: always a status
 * and `{error: reason}` as JSON (ApiErrorBody), because the client shows that reason and has only
 * "HTTP 500" to show for anything else (client/api.ts). Pure; cli/fst/router.ts sends it.
 */
import type { ApiErrorBody, RoutePath, Routes } from "./routes.js";

/** The status of a request that names another project than the loaded one, whatever it asks: nothing was done
 *  for it. A request with a body names it there (`projectId`), any other in its query (`?projectId=`). One that
 *  names none is about the loaded one. */
export const OTHER_PROJECT = 421;

export interface RefusedReply {
  status: number;
  body: ApiErrorBody;
}

type PostPath = { [P in RoutePath]: Routes[P]["method"] extends "POST" ? P : never }[RoutePath];

/** Every route the contract says is a POST: each one changes something, so a link, a prefetch or a
 *  bare curl must not run it. Typed so a new POST route that is not listed does not compile. */
const POST_ROUTES: Record<PostPath, true> = {
  "/load": true,
  "/last-comp": true,
  "/reload": true,
  "/activity": true,
  "/restart": true,
  "/goto/followed": true,
  "/ack-merges": true,
  "/ignore": true,
  "/unignore": true,
  "/marks/feedback": true,
  "/marks/clear": true,
  "/edit/trim": true,
  "/edit/cut": true,
  "/edit/merge": true,
  "/edit/remove-taus": true,
  "/edit/absorb": true,
  "/edit/space": true,
  "/edit/split": true,
  "/edit/music": true,
  "/edit/redact": true,
  "/edit/restore": true,
  "/edit/remove-pool": true,
  "/edit/silence-fillers": true,
  "/edit/spread": true,
  "/edit/delete-range": true,
  "/edit/revert": true,
  "/edit/resolve-slivers": true,
  "/edit/comp": true,
  "/edit/repair": true,
  "/edit/trim-silence": true,
  "/undo": true,
  "/redo": true,
  "/test/reset": true,
  "/test/inject": true,
  "/test/questions": true,
};

/** The refusal of a request made with the wrong method, or null when the method is right. */
export const methodRefusal = (path: string, method: string | undefined): RefusedReply | null =>
  Object.hasOwn(POST_ROUTES, path) && method !== "POST" ? { status: 405, body: { error: `${path} takes POST only` } } : null;

/** A request body that is not JSON: the sender's mistake, not the server's. */
export class BadBody extends Error {}

/** The reply to a request that threw. */
export const failureReply = (err: unknown): RefusedReply => ({
  status: err instanceof BadBody ? 400 : 500,
  body: { error: (err instanceof Error && err.message) || String(err) },
});
