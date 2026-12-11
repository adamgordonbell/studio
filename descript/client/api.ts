// client/api.ts — typed calls to the FST server, checked against lib/fst/routes.ts.
//
// Path, query names, body and reply all come from the one route map the server also builds
// against, so a field renamed on either side is a compile error here. Binary routes (/audio,
// /audition, /spectro), the /peaks tile scheduler and the /events stream don't go through here;
// /events payloads are read with sseData.
import type { ApiErrorBody, BodyPath, RouteBody, RoutePath, RouteQuery, RouteResponse, Routes, SseEvent, SseEvents } from "../lib/fst/routes.js";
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
export function apiUrl<P extends RoutePath>(path: P, query?: RouteQuery<P>): string {
  const parts: string[] = [];
  if (query) {
    for (const [k, v] of Object.entries(query as Record<string, QueryValue>)) {
      if (v !== undefined) parts.push(k + "=" + encodeURIComponent(String(v)));
    }
  }
  return u(parts.length ? path + "?" + parts.join("&") : path);
}

/** GET routes. */
export type GetPath = { [P in RoutePath]: Routes[P]["method"] extends "GET" ? P : never }[RoutePath];
/** POST routes that take no body (their input is the query string). */
export type QueryPostPath = Exclude<{ [P in RoutePath]: Routes[P]["method"] extends "POST" ? P : never }[RoutePath], BodyPath>;

function call<R>(url: string, init: RequestInit): Promise<R> {
  return fetch(url, init).then((r) => {
    if (r.ok) return r.json() as Promise<R>;
    return r
      .json()
      .catch(() => ({}))
      .then((d: Partial<ApiErrorBody>) => {
        throw new ApiError(r.status, d);
      });
  });
}

/** GET a JSON route. A non-2xx rejects with an ApiError. */
export function apiGet<P extends GetPath>(path: P, query?: RouteQuery<P>): Promise<RouteResponse<P>> {
  return call(apiUrl(path, query), { method: "GET" });
}

/** POST a JSON body. A non-2xx rejects with an ApiError. */
export function apiPost<P extends BodyPath>(path: P, body: RouteBody<P>): Promise<RouteResponse<P>> {
  return call(apiUrl(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** POST a route whose input is its query string. A non-2xx rejects with an ApiError. */
export function apiPostQuery<P extends QueryPostPath>(path: P, query?: RouteQuery<P>): Promise<RouteResponse<P>> {
  return call(apiUrl(path, query), { method: "POST" });
}

/** One /events frame's payload, or {} if it would not parse. */
export function sseData<E extends SseEvent>(_event: E, e: MessageEvent<string>): Partial<SseEvents[E]> {
  try {
    return JSON.parse(e.data) as SseEvents[E];
  } catch {
    return {};
  }
}
