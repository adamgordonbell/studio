/**
 * fst-app.ts — the editor's server in this process (cli/fst/app.ts) over a saved document, asked through its
 * routes as the page asks it, with no port and no browser.
 *
 * Import it before anything of lib/ or cli/: the audio cache's folder is read when those load, and the
 * fixture's trimmed audio must not go into the live one.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { App, AppOptions } from "../cli/fst/app.js";
import type { Injection, LocalBackend } from "../cli/fst-backend.js";
import type { Api, ApiReply } from "./fst-e2e-helpers.js";

process.env.STUDIO_AUDIO_CACHE ??= path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-app-"));

/** What a page hears on /events, oldest first. */
export type Heard = { event: string; data: Record<string, unknown> }[];

export interface TestApp extends Api {
  app: App;
  backend: LocalBackend;
  /** the fixture as saved, no state, no injected failures */
  reset(): Promise<void>;
  inject(i: Injection): Promise<void>;
  /** hear what the pages are told */
  listen(): Heard;
  /** a page opens its /events; call what comes back to close it */
  connect(): () => void;
  close(): void;
}

export async function fstApp(fixture: string, comp: string, o: Partial<AppOptions> = {}): Promise<TestApp> {
  const { AUDIO_CACHE_DIR } = await import("../lib/audio-cache-dir.js");
  if (AUDIO_CACHE_DIR !== process.env.STUDIO_AUDIO_CACHE) throw new Error("import fst-app.ts first: the audio cache is the live one");
  const { createApp } = await import("../cli/fst/app.js");
  const { headNumbers, openSession } = await import("../cli/fst/session.js");
  const backendModule = await import("../cli/fst-backend.js");
  const backend = new backendModule.LocalBackend(fixture, "offline-fixture");
  const numbers = headNumbers();
  const load: Parameters<typeof createApp>[0]["load"] = (id, on, files) => openSession({ backend, numbers }, id, on, files);
  const app = await createApp({
    backend, load, comp,
    first: await load(backend.projectId, { typed: comp }),
    allowWrite: true,
    root: "", // no prebuilt page and no lint cache, which are all that read it
    port: 0,
    labelsDir: path.join(import.meta.dirname, "fixtures/ui-edit/labels"),
    exit: (code) => {
      throw new Error(`the server exits (${code})`);
    },
    ...o,
  });
  const get: Api["get"] = (url) => ask(app, "GET", url);
  // as the page posts: an edit says that the page made it, unless the test says who did
  const post: Api["post"] = (url, o) => ask(app, "POST", url, /^\/(edit\/|undo$|redo$)/.test(url) && (o?.data === undefined || (typeof o.data === "object" && !Buffer.isBuffer(o.data))) ? { maker: "editor", ...o?.data } : o?.data);
  const must = async (r: Promise<ApiReply>): Promise<void> => {
    const got = await r;
    if (!got.ok()) throw new Error(`${got.status()} ${await got.text()}`);
  };
  return {
    app, backend, get, post,
    reset: () => must(post("/test/reset")),
    inject: (i) => must(post("/test/inject", { data: i })),
    listen: () => {
      const heard: Heard = [];
      app.pages.add({
        write: (s: string) => {
          const [, event, data] = /^event: (.*)\ndata: (.*)\n\n$/s.exec(s) ?? [];
          if (event) heard.push({ event, data: JSON.parse(data) as Record<string, unknown> });
          return true;
        },
      });
      return heard;
    },
    connect: () => {
      const req = Object.assign(new EventEmitter(), { method: "GET", url: "/events", headers: {} });
      const res = { headersSent: false, writeHead: () => {}, write: () => true, setHeader: () => {} };
      void app.handle(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
      return () => void req.emit("close");
    },
    close: () => app.close(),
  };
}

/** One request, answered. */
export function ask(app: Pick<App, "handle">, method: string, url: string, data?: unknown, headers: http.IncomingHttpHeaders = {}): Promise<ApiReply & { headers: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(data === undefined ? [] : [Buffer.from(typeof data === "string" ? data : JSON.stringify(data))]), { method, url, headers });
  return new Promise((done, failed) => {
    let status = 200;
    const sent: Record<string, unknown> = {};
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      setHeader: (k: string, v: unknown) => void (sent[k] = v),
      writeHead(code: number, more: object = {}) {
        status = code;
        Object.assign(sent, more);
        res.headersSent = true;
      },
      end: (body: string | Buffer = "") => {
        const bytes = Buffer.from(body as Buffer);
        done({ ok: () => status < 400, status: () => status, headers: sent, text: async () => bytes.toString(), json: async () => JSON.parse(bytes.toString()) });
        res.emit("finish");
        res.emit("close");
      },
      destroy: () => failed(new Error(`${url}: the connection was cut`)),
    });
    app.handle(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse).catch(failed);
  });
}
