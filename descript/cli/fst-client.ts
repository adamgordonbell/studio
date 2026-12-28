/**
 * fst-client.ts — the running FST server (`fst-serve`, $FST_URL or http://127.0.0.1:8772) as the
 * command-line tools see it: reads (`/lint`, `/doc`, `/labels`, `/peaks`, `/level`) and the writes the panel's
 * own buttons post (`/edit/*`), so an edit made from the command line lands in History, is undone
 * the same way, and the open tab follows it. Every request names the project the command is about, and the
 * server refuses it once it has another one loaded. Shared by the commands that work through the editor.
 * Not a command.
 */
import { resolveProject } from "../lib/doc-helpers.js";
import { loadCompSegments } from "../lib/fst/derive-segments.js";
import { cname, requireComposition } from "../lib/pick-comp.js";
import type { DescriptDocument, SequenceScope } from "../lib/types.js";
import type { Lbl, Level } from "../lib/edit-points.js";
import type { ApiErrorBody, EditPath, EditStateResponse, HeadRef, LastWrite, ProjectNamed, StatusResponse } from "../lib/fst/routes.js";
import { DEFAULT_FST_PORT } from "../lib/fst/port.js";
import { commandLine, type Rest } from "../lib/command-line.js";
import { needsProject, type CommandName, type EditorCommand } from "../lib/command-table.js";
import { missingFlags, otherProject, sayProject } from "../lib/editor-project.js";
import { isEditPath } from "../lib/fst/read-body.js";
import { newActionId } from "../lib/fst/resolved.js";
import { OTHER_PROJECT } from "../lib/fst/refusal.js";
import { parseProjectId } from "../lib/project-id.js";
import { asJson, FlagError, runningCommand } from "./flags.js";
import { refuseUnlessHead } from "../lib/receipt.js";
import { Refused } from "../lib/refused.js";

/** The editor server, asked for at each request. A test names its own: the default is the editor somebody
 *  has open, and a test's edit would be made in it. */
export function baseUrl(): string {
  const { FST_URL, FST_PORT, VITEST } = process.env;
  if (VITEST && !FST_URL) throw new Error("a test asked the default editor server: set FST_URL to the test's own");
  return (FST_URL ?? `http://127.0.0.1:${FST_PORT ?? DEFAULT_FST_PORT}`).replace(/\/$/, "");
}

/** No editor server answers. */
export class NoServer extends Error {
  constructor() {
    super(`no editor server answers at ${baseUrl()}. \`descript fst <project id>\` starts one on a project (FST_URL names one elsewhere); one that is restarting is back in a few seconds`);
  }
}

/** An editor server answers, and has no project loaded (cli/fst/boot.ts): it goes on trying. */
export class NothingLoaded extends Error {}

/** Ask, whatever project it is about. The server restarts itself onto new code at idle moments and is back
 *  within seconds: `wait` for it. */
async function ask<T>(path: string, wait = true): Promise<T> {
  let r: Response | undefined;
  for (let attempt = 0; attempt < (wait ? 12 : 1) && !r; attempt++) {
    try {
      r = await fetch(baseUrl() + path);
    } catch {
      if (!wait) break;
      if (attempt === 0) console.error(`waiting for the FST server at ${baseUrl()}…`);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
  if (!r) throw new NoServer();
  if (!r.ok) {
    const text = await r.text();
    refuseOther(r.status, text);
    const { reason } = saidNo(text) ?? {};
    if (r.status === 503 && reason !== undefined) throw new NothingLoaded(`the editor server at ${baseUrl()} has no project loaded: ${reason}`);
    throw new Error((r.status < 500 && saidNo(text)?.error) || `${path}: ${r.status} ${text.slice(0, 200)}`);
  }
  return (await r.json()) as T;
}

/** Ask about the command's project (`onProject`). */
export const get = <T>(path: string): Promise<T> => ask<T>(`${path}${path.includes("?") ? "&" : "?"}projectId=${encodeURIComponent(mine().id)}`);

/** The rows of a batch, each with the tickets of the writes applied for it; null outside one. */
let batch: string[][] | null = null;

export async function post<T>(path: string, body: object): Promise<T> {
  const said = { ...body, projectId: mine().id, ...(isEditPath(path) ? { maker: { command: typedNow().name, run } } : {}), ...(batch && path.startsWith("/edit/") ? { defer: true } : {}) };
  const r = await fetch(baseUrl() + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(said) });
  const text = await r.text();
  refuseOther(r.status, text);
  // the server's no: it wrote nothing, and would say so again
  if (r.status >= 400 && r.status < 500) throw new Refused(saidNo(text)?.error ?? `${path}: ${r.status} ${text.slice(0, 400)}`);
  const { error } = saidNo(text) ?? {};
  if (r.status === 503 && error !== undefined) throw new Error(`nothing was done: the editor server takes no edits now (${error})`);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${text.slice(0, 400)}`);
  begun ||= path !== "/goto";
  return (text ? JSON.parse(text) : {}) as T;
}
const saidNo = (text: string): Partial<ApiErrorBody> | undefined => {
  try {
    return JSON.parse(text) as Partial<ApiErrorBody>;
  } catch {
    return undefined;
  }
};

// ── which project, and which head ──

/** The project this command is about: the one typed, else the one that was loaded when it began. */
let project: ProjectNamed | undefined;
/** Has the server done something for this command that changes the project, or what is kept beside it? */
let begun = false;
/** one run in History, however many writes it makes */
let run = "";
const mine = (): ProjectNamed => {
  if (!project) throw new Error("the editor was asked before `onProject`");
  return project;
};
export const theProject = mine;
/** A command to print that works on this one's project. */
export const editorLine = (name: "problems" | "edge" | "mute" | "cut" | "spread", rest: Rest): string => commandLine(name, mine().id, rest);

/** The editor has another project loaded than the command is about. */
export class OtherProject extends Refused {}
const other = (asked: ProjectNamed, loaded: ProjectNamed): OtherProject =>
  new OtherProject(otherProject(typedNow(), { asked: { ...asked, name: asked.name ?? (project?.id === asked.id ? project.name : undefined) }, loaded }, begun));
function refuseOther(status: number, text: string): void {
  const said = status === OTHER_PROJECT ? saidNo(text)?.otherProject : undefined;
  if (said) throw other(said.asked, said.loaded);
}
/** What a reply says it is about. A server running since before it compared the ids itself answers all the same. */
function isMine(id: string | undefined): void {
  if (id && id !== mine().id) throw other(mine(), { id });
}
/** The command as typed, less the words that say its project otherwise than by `--project`. */
let typed: { name: CommandName; argv: readonly string[] } | undefined;
const typedNow = () => {
  if (!typed) throw new Error("the editor was asked before `onProject`");
  return typed;
};

/** The loaded project's id, where `ref` is the start of it (6 letters or more); else `ref`. */
export async function loadedAs(ref: string): Promise<string> {
  if (parseProjectId(ref) || ref.length < 6) return ref;
  const { projectId } = await ask<Standing>("/status");
  return projectId.startsWith(ref) ? projectId : ref;
}

/** How the editor stands. A server running since before a field was added leaves it out. */
export type Standing = Pick<StatusResponse, "projectId"> & Partial<StatusResponse>;

/** The first thing asked of the editor: settles which project the command `name` is about, by its row
 *  (lib/command-table.ts `NamesProject`). Every request after it names that project. Ends the command when
 *  another is loaded, and when a flag it needs is not there.
 *    doing  which of its operations it is, as typed
 *    comp   it works in one composition, so `--comp` is needed
 *    wait   for a server that does not answer (it may be restarting) */
export async function onProject(name: EditorCommand, options: { project?: string; comp?: string }, o: { doing?: string; comp: boolean; argv?: readonly string[]; wait?: boolean }): Promise<Standing> {
  begin(name, o.argv);
  const id = options.project === undefined ? undefined : (parseProjectId(options.project) ?? options.project);
  const required = needsProject(name, o.doing);
  const missing = { project: required && id === undefined, comp: o.comp && !options.comp };
  let now: Standing | undefined;
  try {
    now = await ask<Standing>(`/status${id === undefined ? "" : `?projectId=${encodeURIComponent(id)}`}`, o.wait !== false && !missing.project);
  } catch (e) {
    if (!missing.project || !(e instanceof NoServer)) throw e;
  }
  const loaded = now && { id: now.projectId, name: now.project, compositions: now.compositions };
  if (id !== undefined && loaded && loaded.id !== id) throw other({ id }, loaded);
  if (!now || !loaded || missing.project || missing.comp) throw new FlagError(missingFlags(typedNow(), missing, loaded));
  project = { id: loaded.id, name: loaded.name };
  if (!required) (asJson() ? console.error : console.log)(`project ${sayProject(project)}`);
  return now;
}

function begin(name: CommandName, argv: readonly string[] = runningCommand()?.argv ?? []): void {
  typed = { name, argv };
  project = undefined;
  begun = false;
  run = newActionId();
  forgetClips();
}
/** The same for a command that was given its project and found it open in the editor (cli/editor-or-direct.ts). */
export function onOpenProject(name: CommandName, now: Standing): void {
  begin(name);
  project = { id: now.projectId, name: now.project };
}

/** The head the next write is to be made on, and no other (`--if-head`): each write moves it to its own. */
let onHead: number | undefined;
export const anyHead = (): void => void (onHead = undefined);
export const headAsked = (): { baseSeq?: number } => (onHead === undefined ? {} : { baseSeq: onHead });
/** `--if-head <revision>`, as a receipt gives it or the start of it: until `anyHead`, every write of this
 *  command is refused when somebody else's got in before it. */
export function onlyIfHead(typed: string, now: { seq: number; saved: string }): void {
  refuseUnlessHead(typed, now.saved);
  onHead = now.seq;
}
export const editState = async (): Promise<EditStateResponse> => {
  const s = await get<EditStateResponse>("/edit-state?settled=1");
  isMine((s.head as HeadRef | undefined)?.projectId);
  return s;
};

/** The writes made since the last `takeTickets`, by the names the server gave them. */
const tickets: string[] = [];
export const takeTickets = (): string[] => tickets.splice(0);

/** Post one edit and wait for it: applied, and outside a batch saved and relinted. What became of this
 *  one, whatever others were made after it; null when the server no longer knows (it has restarted). */
export async function write(path: EditPath, body: object): Promise<LastWrite | null> {
  const { ticket } = await post<{ ticket: string }>(path, { ...body, ...headAsked() });
  tickets.push(ticket);
  const last = await outcome(ticket, !batch);
  if (last?.ok !== false) batch?.at(-1)?.push(ticket);
  if (onHead !== undefined && last?.ok) onHead = last.seq;
  forgetClips();
  return last;
}
/** What became of a write, whichever project is loaded by now. */
export const outcome = async (ticket: string, saved: boolean): Promise<LastWrite | null> =>
  (await ask<EditStateResponse>(`/edit-state?${saved ? "settled=1&" : ""}write=${encodeURIComponent(ticket)}`)).last;

/** Why a write is not in the project: in one line, and what was wrong when there is more to say. */
export const whyLost = ({ error, why }: Pick<LastWrite, "error" | "why">): string => [error || "no reason given", ...(why ? [why] : [])].join("\n");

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
  await ask("/edit-state?settled=1");
  for (const [i, mine] of tickets.entries())
    for (const t of mine) {
      const last = await outcome(t, true);
      if (!last?.ok) out[i].lost ??= last ? whyLost(last) : UNKNOWN;
    }
  return out;
}
export const UNKNOWN = "the server no longer says how it went (it has restarted): `problems list` says how it stands now";

export type Clip = Extract<ReturnType<typeof loadCompSegments>[number], { kind: "audio" }>;
type Project = ReturnType<typeof resolveProject>;

/** The composition's clips, from the server's document (a name that means none or several throws,
 *  lib/pick-comp.ts); kept for the run until an edit is made
 *  (`forgetClips`), so a sheet of many rows reads the document once. */
let clipsMemo: { asked: string; comp: string; clips: Clip[]; project: Project } | undefined;
export const forgetClips = (): void => {
  clipsMemo = undefined;
};
export async function compClips(comp: string): Promise<{ comp: string; clips: Clip[]; project: Project }> {
  if (clipsMemo?.asked === comp) return clipsMemo;
  const d = await get<{ doc: DescriptDocument; projectId?: string; scope?: SequenceScope }>(`/doc?look=1&comp=${encodeURIComponent(comp)}`);
  isMine(d.projectId);
  const project = resolveProject(d.doc, d.scope ? { scope: d.scope } : undefined);
  const c = requireComposition(project.compositions, comp);
  clipsMemo = { asked: comp, comp: cname(c), clips: loadCompSegments(c).filter((x): x is Clip => x.kind === "audio"), project };
  return clipsMemo;
}
/** The composition a command works in, by its own name. */
export const compNamed = async (comp = ""): Promise<string> => (await compClips(comp)).comp;
export async function clipAround(comp: string, tauId: string): Promise<{ me: Clip; prev?: Clip; next?: Clip; n: number; of: number; project: Project } | undefined> {
  const { clips, project } = await compClips(comp);
  const i = clips.findIndex((x) => x.tauId === tauId);
  return i < 0 ? undefined : { me: clips[i], prev: clips[i - 1], next: clips[i + 1], n: i + 1, of: clips.length, project };
}

/** Whose sequence is meant where a project has several: `comp`'s; none takes the one a page has open. */
export const inComp = (comp: string | undefined): string => (!comp ? "" : `&comp=${encodeURIComponent(comp)}`);

type TrackLbls = { k: number; name: string; quiet?: number; labels: Lbl[] };
/** Each track's labels over a stretch of sequence time, in lane order (k = the `/peaks` track). */
export async function trackLabels(comp: string | undefined, s0: number, s1: number): Promise<TrackLbls[]> {
  const out: TrackLbls[] = [];
  for (let k = 0; k < 8; k++) {
    const l = await get<{ name: string | null; quiet?: number; labels: Lbl[] }>(`/labels?track=${k}&s0=${Math.max(0, s0)}&s1=${s1}${inComp(comp)}`);
    if (!l.name) break;
    out.push({ k, name: l.name, quiet: l.quiet, labels: l.labels });
  }
  return out;
}

/** One track's rms level over a stretch of sequence time, `hz` bins a second. */
export async function trackLevel(comp: string | undefined, { k, quiet }: Pick<TrackLbls, "k" | "quiet">, s0: number, s1: number, hz = 100): Promise<Level> {
  const a = Math.max(0, s0);
  const n = Math.max(1, Math.round((s1 - a) * hz));
  const p = await get<[number, number][]>(`/peaks?track=${k}&s0=${a}&s1=${a + n / hz}&n=${n}&mode=rms${inComp(comp)}`);
  return { rms: p.map(([, hi]) => hi), hz, t0: a, quiet };
}

/** The names of the tracks (lanes) of the sequence `comp` plays. */
export async function trackNames(comp: string): Promise<string[]> {
  return (await trackLabels(comp, 0, 0.1)).map((t) => t.name);
}
