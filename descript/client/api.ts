// client/api.ts — typed calls to the FST server, checked against lib/fst/routes.ts.
//
// Path, query names, body and reply all come from the one route map the server also builds
// against, so a field renamed on either side is a compile error here. Audio comes back as bytes
// (apiBlob); the tile schedulers (/peaks, /spectro, the raw /audition pages) and the /events stream
// fetch for themselves. /events comes in through `listen`, which has a handler for every event there is.
import type { ApiErrorBody, BinaryRoutes, BodyPath, RouteBody, RoutePath, RouteQuery, RouteResponse, Routes, SseEvent, SseEvents } from "../lib/fst/routes.js";
import { u } from "./mount.js";

/** A refused request: the HTTP status and the server's JSON error body ({} when it sent none). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly payload: Partial<ApiErrorBody>,
  ) {
    super(payload.error || "HTTP " + status);
  }
}

type QueryValue = string | number | undefined;

/** `path?k=v&…` with each value URI-encoded, in the order given; undefined values are left out. */
export function apiUrl<P extends RoutePath | keyof BinaryRoutes>(path: P, query?: RouteQuery<P>): string {
  const parts: string[] = [];
  if (query) {
    for (const [k, v] of Object.entries(query as Record<string, QueryValue>)) {
      if (v !== undefined) parts.push(k + "=" + encodeURIComponent(String(v)));
    }
  }
  return u(parts.length ? path + "?" + parts.join("&") : path);
}

/** This page, among those open on the server: it says so when it loads a project, and knows the notice
 *  every page gets of that load for its own. */
export const PAGE_ID = Math.random().toString(36).slice(2);

/** GET routes. */
export type GetPath = { [P in RoutePath]: Routes[P]["method"] extends "GET" ? P : never }[RoutePath];
/** POST routes that take no body (their input is the query string). */
export type QueryPostPath = Exclude<{ [P in RoutePath]: Routes[P]["method"] extends "POST" ? P : never }[RoutePath], BodyPath>;

/** The reply, or an ApiError for a non-2xx. */
function send(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, init).then((r) => {
    if (r.ok) return r;
    return r
      .json()
      .catch(() => ({}))
      .then((d: Partial<ApiErrorBody>) => {
        throw new ApiError(r.status, d);
      });
  });
}
const call = <R>(url: string, init: RequestInit): Promise<R> => send(url, init).then((r) => r.json() as Promise<R>);

/** GET a route that answers with bytes. A non-2xx rejects with an ApiError, so a refusal is never played. */
export function apiBlob<P extends keyof BinaryRoutes>(path: P, query: RouteQuery<P>): Promise<Blob> {
  return send(apiUrl(path, query), { method: "GET" }).then((r) => r.blob());
}

/** GET a JSON route. A non-2xx rejects with an ApiError. */
export function apiGet<P extends GetPath>(path: P, query?: RouteQuery<P>): Promise<RouteResponse<P>> {
  return call(apiUrl(path, query), { method: "GET" });
}

/** POST a JSON body. A non-2xx rejects with an ApiError; no answer within `giveUpMs`, with a TimeoutError. */
export function apiPost<P extends BodyPath>(path: P, body: RouteBody<P>, giveUpMs?: number): Promise<RouteResponse<P>> {
  return call(apiUrl(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: giveUpMs === undefined ? undefined : AbortSignal.timeout(giveUpMs) });
}

/** POST a route whose input is its query string. A non-2xx rejects with an ApiError. */
export function apiPostQuery<P extends QueryPostPath>(path: P, query?: RouteQuery<P>): Promise<RouteResponse<P>> {
  return call(apiUrl(path, query), { method: "POST" });
}

/** What the page does with each event of the stream. One the server gains and this lacks does not compile. */
export type SseHandlers = { [E in SseEvent]: (data: SseEvents[E]) => void };

/** Hand every frame of `es` to its handler; one that does not parse is said and passed over. */
export function listen(es: Pick<EventSource, "addEventListener">, on: SseHandlers): void {
  const hear = <E extends SseEvent>(event: E): void =>
    es.addEventListener(event, (e: MessageEvent<string>) => {
      let data: SseEvents[E];
      try {
        data = JSON.parse(e.data) as SseEvents[E];
      } catch {
        console.error(`[events] ${event}: not JSON`, e.data);
        return;
      }
      on[event](data);
    });
  for (const event of Object.keys(on) as SseEvent[]) hear(event);
}
