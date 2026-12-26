/**
 * reply.ts — answering one request: JSON, bytes or a refusal, and its query by the contract's names.
 *
 * In: a request and its response. Out: the bytes on the wire (gzipped when the client takes it and it
 * pays). Owns nothing. Must not know which routes there are, or the open project.
 */
import type http from "node:http";
import * as zlib from "node:zlib";
import { gzipOf, type Body } from "../../lib/fst/reply-cache.js";
import { BadBody } from "../../lib/fst/refusal.js";
import type { ApiErrorBody, BinaryRoutes, RoutePath, RouteQuery, RouteResponse } from "../../lib/fst/routes.js";

/** What answers a request needs of the response: the one `node:http` gives, or a test's. */
export type Res = Pick<http.ServerResponse, "writeHead" | "end">;

export interface Reply {
  /** `gzip`: also for a type that is not always worth it. */
  send(contentType: string, body: string | Buffer, opts?: { gzip?: boolean }): void;
  /** A memoised JSON reply (lib/fst/reply-cache.ts): the same bytes `send` would write for
   *  `body.json`, its gzip made once and kept with it. */
  sendBody(body: Body): void;
  /** A route's JSON reply, built against its contract (lib/fst/routes.ts). */
  sendJson<P extends RoutePath>(path: P, payload: RouteResponse<P>): void;
  /** The one way a request is refused: a status and the reason as JSON (lib/fst/refusal.ts). */
  sendError(status: number, body: ApiErrorBody): void;
  acceptsGzip(): boolean;
  /** A query parameter by its contract name. */
  query<P extends RoutePath | keyof BinaryRoutes>(path: P, key: keyof RouteQuery<P> & string): string | null;
  /** The same, read as a number: `or` when it is not given, a refusal (400) when it is and is not one. */
  number<P extends RoutePath | keyof BinaryRoutes>(path: P, key: keyof RouteQuery<P> & string, or: number, kind?: "count" | "index"): number;
}

/** A query's number. `count`: a whole number from 1; `index`: one from 0. Throws `BadBody`: a NaN let through
 *  reads the wrong stretch of audio, or asks for an array of no length, and answers as if that were right. */
export function queryNumber(key: string, text: string | null, or: number, kind?: "count" | "index"): number {
  if (text === null) return or;
  const n = text.trim() === "" ? NaN : Number(text);
  const least = kind === undefined ? -Infinity : kind === "count" ? 1 : 0;
  if (!Number.isFinite(n) || n < least || (kind !== undefined && !Number.isInteger(n))) throw new BadBody(`${key} is not ${kind === undefined ? "a number" : `a whole number from ${least}`}: "${text}"`);
  return n;
}

/** octet-stream is /spectro: its cells are ~50% floor bytes on real tape (mutes, empty high bands),
 *  so they gzip hard. audio/wav stays out,
 *  but for the recorded pages the browser keeps, which ask for it: ~40% of the size, for ~30 ms each. */
const COMPRESSIBLE = ["application/json", "text/html", "application/octet-stream"];
/** Below this a gzip is not worth its header. */
const SMALL = 1024;

export function replyFor(headers: http.IncomingHttpHeaders, res: Res, url: URL): Reply {
  // gzip is a transport content-coding: only for a client that says it takes it, so one that does not
  // (a raw curl) gets the bytes as they are.
  const acceptsGzip = (): boolean => /\bgzip\b/.test(String(headers["accept-encoding"] ?? ""));
  const send = (ct: string, body: string | Buffer, opts?: { gzip?: boolean }): void => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    if (acceptsGzip() && (opts?.gzip || COMPRESSIBLE.some((c) => ct.startsWith(c))) && buf.length > SMALL) {
      const gz = zlib.gzipSync(buf);
      res.writeHead(200, { "Content-Type": ct, "Content-Encoding": "gzip" });
      res.end(gz);
    } else {
      res.writeHead(200, { "Content-Type": ct });
      res.end(buf);
    }
  };
  return {
    acceptsGzip,
    send,
    sendBody: (body) => {
      // a body kept as its gzip alone goes out as that: its caller asked `acceptsGzip` first
      if (acceptsGzip() && (body.json === "" || Buffer.byteLength(body.json) > SMALL)) {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
        res.end(gzipOf(body));
      } else send("application/json", body.json);
    },
    sendJson: (_path, payload) => send("application/json", JSON.stringify(payload)),
    sendError: (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    },
    query: (_path, key) => url.searchParams.get(key),
    number: (_path, key, or, kind) => queryNumber(key, url.searchParams.get(key), or, kind),
  };
}

/** Read and parse a JSON request body. Untrusted: each route reads it through a typed reader (lib/fst/read-body.ts). */
export function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      let body: unknown;
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {};
      } catch (e) {
        return reject(new BadBody(`the request body is not JSON: ${(e as Error).message}`));
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return reject(new BadBody("the request body is not a JSON object"));
      resolve(body as Record<string, unknown>);
    });
    req.on("error", reject);
  });
}
