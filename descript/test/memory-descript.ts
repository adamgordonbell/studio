/**
 * memory-descript.ts — Descript as our commands know it, held in memory: the part of its HTTP API they use,
 * behind `fetch`. The commands, their transport and their saves run as they are; only the far end is this.
 *
 * It answers as the server was seen to (lib/transport/, docs in the comments there):
 *   - a commit on an older base is taken, gets its place in the log, and is `main: false`: no document has it
 *   - a commit without its `debug` block is refused (400)
 *   - a project has the sound of an asset once it was copied into it; what it does not have is a 404
 *
 * Its projects are always at a snapshot of their head, where the server's may have commits on top of one.
 */
import { applyDelta } from "../lib/transport/validate-project-lib.js";
import type { ApiCommit, DescriptDocument } from "../lib/types.js";

const API = "https://api.descript.com/v2";
/** Where the sound of an asset is read from. No such host: only `fetch` below answers it. */
const SOUND = "https://sound.invalid/";

interface Project {
  id: string;
  name: string;
  /** the document at the head, as text; undefined until the first commit */
  doc?: string;
  head?: string;
  log: { graph: ApiCommit["graph"]; edit?: ApiCommit["edit"]; server: { index: number; main: boolean; timestamp: string } }[];
  /** guids of the assets whose sound it has */
  assets: Set<string>;
}

class Answer extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** An editor server on this machine is asked as it is: it is no part of Descript. */
const onThisMachine = globalThis.fetch;

export class MemoryDescript {
  private readonly projects = new Map<string, Project>();

  /** `sound`: an asset's file, by guid. */
  constructor(private readonly sound: (guid: string) => string) {}

  /** A project that is there from the start, with the sound of all its assets. */
  put(id: string, name: string, doc: DescriptDocument): void {
    const assets = new Set(doc.mediaLibrary.mediaRefs.flatMap((r) => (r.assetGuid ? [r.assetGuid] : [])));
    this.projects.set(id, { id, name, doc: JSON.stringify(doc), head: `${id}-head`, log: [], assets });
  }

  /** The name of each project there is, by id. */
  names = (): Map<string, string> => new Map([...this.projects.values()].map((p) => [p.id, p.name]));
  /** The document at a project's head: your own copy. */
  docOf(id: string): DescriptDocument {
    const { doc } = this.project(id);
    if (!doc) throw new Error(`project ${id} has no document`);
    return JSON.parse(doc) as DescriptDocument;
  }

  /** A project as it is now, to be put back so by what this returns. */
  remember(id: string): () => void {
    const was = structuredClone(this.project(id));
    return () => void this.projects.set(id, structuredClone(was));
  }

  /** Stands in for the global `fetch`. */
  fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input), method = init?.method ?? "GET";
    if (url.startsWith(SOUND)) return Promise.resolve(new Response(this.sound(url.slice(SOUND.length)), { headers: { "content-type": "audio/wav" } }));
    if (url.startsWith("http://127.0.0.1:")) return onThisMachine(input, init);
    if (!url.startsWith(API)) return Promise.reject(new Error(`no network in this test: ${method} ${url}`));
    const at = url.slice(API.length);
    try {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const json = this.answer(method, new URL(at, "http://x"), body);
      return Promise.resolve(new Response(typeof json === "string" ? json : JSON.stringify(json ?? {}), { status: 200 }));
    } catch (e) {
      if (!(e instanceof Answer)) return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      return Promise.resolve(new Response(JSON.stringify({ error: e.message }), { status: e.status }));
    }
  };

  private project(id: string | undefined): Project {
    const p = this.projects.get(id ?? "");
    if (!p) throw new Answer(404, `no project ${id}`);
    return p;
  }

  /** The body of the answer: an object, or a text of JSON as it is. */
  private answer(method: string, { pathname, searchParams }: URL, body: Record<string, unknown>): unknown {
    const parts = pathname.split("/").slice(1);
    const is = (m: string, ...shape: string[]) => method === m && parts.length === shape.length && shape.every((s, i) => s === "*" || s === parts[i]);

    if (is("POST", "projects")) {
      const { id, name } = body as { id: string; name: string };
      if (this.projects.has(id)) throw new Answer(409, `project ${id} is there already`);
      this.projects.set(id, { id, name, log: [], assets: new Set() });
      return { id, name };
    }
    if (is("GET", "projects", "*")) { const { id, name } = this.project(parts[1]); return { id, name }; }
    if (is("DELETE", "projects", "*")) return void this.projects.delete(this.project(parts[1]).id);
    if (is("POST", "users", "me", "projects", "*", "view")) return void this.project(parts[3]);

    if (is("GET", "projects", "*", "collab", "sparse_graph")) {
      const p = this.project(parts[1]);
      return { index: p.log.length, commits: [], ...(p.doc ? { snapshot: { id: p.id, commit: { ref: p.head } } } : {}) };
    }
    if (is("GET", "snapshots", "*")) return this.project(parts[1]).doc;
    if (is("GET", "projects", "*", "collab", "commits")) {
      const { log } = this.project(parts[1]);
      return { commits: log.slice(Number(searchParams.get("index") ?? 0)), index: log.length, partial: false };
    }
    if (is("POST", "projects", "*", "collab", "commits")) return this.commit(this.project(parts[1]), body.commits as ApiCommit[]);

    if (is("POST", "projects", "*", "media_assets", "*")) {
      const from = this.project(body.source_project_id as string);
      if (!from.assets.has(parts[3])) throw new Answer(404, `no asset ${parts[3]} in ${from.id}`);
      return void this.project(parts[1]).assets.add(parts[3]);
    }
    if (is("GET", "projects", "*", "media_assets", "*", "artifacts")) {
      if (!this.project(parts[1]).assets.has(parts[3])) throw new Answer(404, `no asset ${parts[3]}`);
      return [{ quality: "transcribable", content_type: "audio/wav", read_url: `${SOUND}${parts[3]}` }];
    }
    throw new Error(`the Descript of this test has no ${method} ${pathname}: add it to test/memory-descript.ts as the server answers it`);
  }

  private commit(p: Project, commits: ApiCommit[]): { index: number } {
    for (const { graph, debug, edit } of commits) {
      const { app, client } = (debug ?? {}) as { app?: object; client?: object };
      if (!app || !client) throw new Answer(400, "Invalid request payload input");
      const main = graph.baseRef === p.head;
      if (main) {
        p.doc = JSON.stringify(applyDelta(p.doc === undefined ? undefined : JSON.parse(p.doc), graph.delta));
        p.head = graph.ref;
      }
      p.log.push({ graph, ...(edit ? { edit } : {}), server: { index: p.log.length, main, timestamp: new Date().toISOString() } });
    }
    return { index: p.log.length };
  }
}
