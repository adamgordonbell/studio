/**
 * fst-client.ts — the running FST server (`fst-serve`, $FST_URL or http://127.0.0.1:8772) as the
 * command-line tools see it: reads (`/lint`, `/doc`, `/labels`, `/peaks`) and the writes the panel's
 * own buttons post (`/edit/*`), so an edit made from the command line lands in History, is undone
 * the same way, and the open tab follows it. Shared by `problems` and the generic edit commands
 * (cli/fst-ops.ts). Not a command.
 */
import { resolveProject } from "../lib/doc-helpers.js";
import { loadCompSegments } from "../lib/fst/derive-segments.js";
import { cname, requireComposition, soleComposition } from "../lib/pick-comp.js";
import type { DescriptDocument, SequenceScope } from "../lib/types.js";
import type { Lbl, Level } from "../lib/edit-points.js";
import type { EditPath, EditQueued, EditStateResponse, LastWrite } from "../lib/fst/routes.js";

export const BASE = (process.env.FST_URL ?? `http://127.0.0.1:${process.env.FST_PORT ?? "8772"}`).replace(/\/$/, "");

export async function get<T>(path: string): Promise<T> {
  // The server restarts itself onto new code at idle moments and is back within seconds: wait for it once.
  let r: Response | undefined;
  for (let attempt = 0; attempt < 12 && !r; attempt++) {
    try {
      r = await fetch(BASE + path);
    } catch {
      if (attempt === 0) console.error(`waiting for the FST server at ${BASE}…`);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
  if (!r) throw new Error(`no FST server at ${BASE} (start fst-serve, or set FST_URL)`);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as T;
}

/** The rows of a batch, each with the tickets of the writes applied for it; null outside one. */
let batch: string[][] | null = null;

export async function post<T>(path: string, body: unknown): Promise<T> {
  if (batch && path.startsWith("/edit/") && body && typeof body === "object") body = { ...body, defer: true };
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** Post one edit and wait for it: applied, and outside a batch saved and relinted. What became of this
 *  one, whatever others were made after it; null when the server no longer knows (it has restarted). */
export async function write(path: EditPath, body: object): Promise<LastWrite | null> {
  const { ticket } = await post<EditQueued>(path, body);
  const last = await outcome(ticket, !batch);
  if (last?.ok !== false) batch?.at(-1)?.push(ticket);
  forgetClips();
  return last;
}
const outcome = async (ticket: string, saved: boolean): Promise<LastWrite | null> =>
  (await get<EditStateResponse>(`/edit-state?${saved ? "settled=1&" : ""}write=${encodeURIComponent(ticket)}`)).last;

/** How one row of a batch went. `refused`: why it was not made, or not all of it. `lost`: why what was
 *  made for it is not saved, or not known to be. */
export interface RowOutcome {
  refused?: string;
  lost?: string;
}

/** Several rows, one option: the server relints once, after the last, and a row is done only when each
 *  of its writes is saved. `resolve` makes one row's writes. */
export async function inBatch<T>(rows: readonly T[], resolve: (row: T) => Promise<void>): Promise<RowOutcome[]> {
  const out: RowOutcome[] = [];
  const tickets: string[][] = [];
  batch = tickets;
  try {
    for (const row of rows) {
      tickets.push([]);
      out.push(await resolve(row).then(() => ({}), (e: unknown) => ({ refused: (e as Error).message })));
    }
  } finally {
    batch = null;
  }
  await get("/edit-state?settled=1");
  for (const [i, mine] of tickets.entries())
    for (const t of mine) {
      const last = await outcome(t, true);
      if (!last?.ok) out[i].lost ??= last ? (last.error ?? "no reason given") : UNKNOWN;
    }
  return out;
}
export const UNKNOWN = "the server no longer says how it went (it has restarted): check with `descript problems`";

export type Clip = Extract<ReturnType<typeof loadCompSegments>[number], { kind: "audio" }>;
type Project = ReturnType<typeof resolveProject>;

/** The composition's clips, from the server's document (a name that means none or several throws,
 *  lib/pick-comp.ts); kept for the run until an edit is made
 *  (`forgetClips`), so a sheet of many rows reads the document once. */
let clipsMemo: { typed: string; comp: string; clips: Clip[]; project: Project } | undefined;
export const forgetClips = (): void => {
  clipsMemo = undefined;
};
export async function compClips(comp: string): Promise<{ comp: string; clips: Clip[]; project: Project }> {
  if (clipsMemo?.typed === comp) return clipsMemo;
  const d = await get<{ doc: DescriptDocument; scope?: SequenceScope }>(`/doc?comp=${encodeURIComponent(comp)}`);
  const project = resolveProject(d.doc, d.scope ? { scope: d.scope } : undefined);
  const c = requireComposition(project.compositions, comp);
  clipsMemo = { typed: comp, comp: cname(c), clips: loadCompSegments(c).filter((x): x is Clip => x.kind === "audio"), project };
  return clipsMemo;
}
/** The composition a write works in, by its own name: the one typed, else the project's only one
 *  (never the one the server has open). */
export async function compToEdit(typed: string | undefined): Promise<string> {
  if (typed) return (await compClips(typed)).comp;
  const { doc } = await get<{ doc: DescriptDocument }>("/doc");
  return soleComposition(doc.compositions).name ?? "?";
}
export async function clipAround(comp: string, tauId: string): Promise<{ me: Clip; prev?: Clip; next?: Clip; n: number; of: number; project: Project } | undefined> {
  const { clips, project } = await compClips(comp);
  const i = clips.findIndex((x) => x.tauId === tauId);
  return i < 0 ? undefined : { me: clips[i], prev: clips[i - 1], next: clips[i + 1], n: i + 1, of: clips.length, project };
}

/** Each track's labels over a stretch of sequence time, in lane order (k = the `/peaks` track). */
export async function trackLabels(s0: number, s1: number): Promise<{ k: number; name: string; labels: Lbl[] }[]> {
  const out: { k: number; name: string; labels: Lbl[] }[] = [];
  for (let k = 0; k < 8; k++) {
    const l = await get<{ name: string | null; labels: Lbl[] }>(`/labels?track=${k}&s0=${Math.max(0, s0)}&s1=${s1}`);
    if (!l.name) break;
    out.push({ k, name: l.name, labels: l.labels });
  }
  return out;
}

/** One track's rms level over a stretch of sequence time, `hz` bins a second. */
export async function trackLevel(k: number, s0: number, s1: number, hz = 100): Promise<Level> {
  const a = Math.max(0, s0);
  const n = Math.max(1, Math.round((s1 - a) * hz));
  const p = await get<[number, number][]>(`/peaks?track=${k}&s0=${a}&s1=${a + n / hz}&n=${n}&mode=rms`);
  return { rms: p.map(([, hi]) => hi), hz, t0: a };
}

/** The names of the tracks (lanes) of the loaded project. */
export async function trackNames(): Promise<string[]> {
  return (await trackLabels(0, 0.1)).map((t) => t.name);
}
