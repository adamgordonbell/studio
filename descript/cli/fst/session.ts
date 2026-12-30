/**
 * session.ts — one opening of a project: its document as edited so far, and a view of it for each
 * sequence it can be worked in.
 *
 * In: the backend and which project and composition to open. Out: the head (document, number, hash) and,
 * for a composition, the view it is worked in. Owns the in-memory head and what is derived from it alone.
 * Must not know requests, saves or lints: those hang their own state on the session or the view.
 *
 * Sequence twins (lib/sequence-twins.ts) are sequences over the same recordings. Over twins a composition
 * is worked in within the sequence it plays, so that the tracks, their audio, the findings and the edits
 * are that twin's alone. A project without twins has one view, of all of it.
 */
import path from "node:path";
import { createHash } from "node:crypto";
import type { FstBackend } from "../fst-backend.js";
import type { TrackSource } from "../../lib/fst/source-model.js";
import { sourceModel, type SourceModel } from "../../lib/fst/source-model.js";
import { decodeToCachedPcm } from "../../lib/audio/wav-peaks.js";
import { resolveProject } from "../../lib/doc-helpers.js";
import { readMergeAcks } from "../../lib/fst/merge-acks.js";
import { ReplyCache } from "../../lib/fst/reply-cache.js";
import { readResolved, rowsInScope, type ActionEntry } from "../../lib/fst/resolved.js";
import type { ApiErrorBody, BannerNote, HeadRef, ReturnGateBlock } from "../../lib/fst/routes.js";
import { serializeDoc } from "../../lib/hash-doc.js";
import { cname, pickCompByName, requireCompByName } from "../../lib/pick-comp.js";
import { compositionScope, twinGroups } from "../../lib/sequence-twins.js";
import { musicLayers } from "../../lib/fst/music-view.js";
import type { MergeWarning } from "../../lib/transport/history.js";
import type { DescriptDocument, ResolvedComposition, ResolvedProject, SequenceScope } from "../../lib/types.js";

const hashes = new WeakMap<DescriptDocument, string>();
/** SHA-1 of the document as lib/hash-doc.ts writes it: the client works out the same one (`hashDocAsync`)
 *  and confirms its optimistic edits by it. Worked out once for each: a document is never changed in place. */
export function hashDoc(doc: DescriptDocument): string {
  const known = hashes.get(doc);
  if (known !== undefined) return known;
  const hash = createHash("sha1").update(serializeDoc(doc)).digest("hex");
  hashes.set(doc, hash);
  return hash;
}

/** The same for the same content, whatever order its keys are in: a document read back from Descript may have
 *  another. Slow (it sorts them all), so only for one that is not sure to have been saved. */
export const contentHash = (doc: DescriptDocument): string =>
  createHash("sha1").update(JSON.stringify(doc, (_k, v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v))).digest("hex");

/** The return gate's verdict on a view (cli/fst/gate.ts): what refuses every write in it, or a note. */
export interface GateState {
  block: ReturnGateBlock | null;
  notice: BannerNote | null;
}
const NOT_GATED: GateState = { block: null, notice: null };

/** The project within one sequence twin, or all of it when it has none. */
export class View {
  /** The big replies last built from this view (lib/fst/reply-cache.ts); emptied when the head moves. */
  readonly replies = new ReplyCache();
  private held: { doc: DescriptDocument; project: ResolvedProject; sources: SourceModel };
  private judged: GateState | null = null;

  constructor(
    readonly session: Session,
    readonly scope: SequenceScope | undefined,
    /** the session's document resolved within `scope`, when the caller has it */
    project?: ResolvedProject,
  ) {
    this.held = this.resolve(session.doc, project);
  }

  /** The head, resolved within this view. */
  get project(): ResolvedProject {
    return this.current().project;
  }

  /** Which files each ref of the head plays, and through which taus. */
  get sources(): SourceModel {
    return this.current().sources;
  }

  comp(name: string | undefined): ResolvedComposition | null {
    return pickCompByName(this.project.compositions, name);
  }

  /** The action log on disk, less the rows made in another twin. */
  log(): ActionEntry[] {
    return rowsInScope(readResolved(this.session.projectId), this.scope);
  }

  /** Decided when first asked for and kept: the load's verdict stands for as long as the project is open. */
  get gate(): GateState {
    return (this.judged ??= this.session.judge(this.project));
  }
  set gate(g: GateState) {
    this.judged = g;
  }

  /** `doc` as this view would hold it (the `doc` that comes back may be a repaired copy). Throws when it cannot be drawn (a track without a timeline). */
  resolve(doc: DescriptDocument, project = resolveProject(doc, this.scope ? { scope: this.scope } : undefined)) {
    return { doc: project.doc, project, sources: sourceModel(project, this.session.pcmByTrack, "the open project") };
  }

  /** The session's head is now `next`. */
  hold(next: ReturnType<View["resolve"]>): void {
    this.held = next;
  }

  private current() {
    if (this.held.doc !== this.session.doc) this.held = this.resolve(this.session.doc);
    return this.held;
  }
}

/** A composition, and the view it is worked in. */
export interface Place {
  view: View;
  /** as it was asked for; it may name none (`view.comp`) */
  name: string;
  /** over twins, why the composition cannot say which one it is worked in: edits there are refused */
  problem: string | null;
}

export class Session {
  private readonly views = new Map<string, View>();
  private open: Place;
  private headHash: string | null = null;
  /** Refs that play a file of their own (narration, an overdub): found when a composition that has them is
   *  opened. No edit moves them. */
  private readonly standalone = new Map<string, TrackSource[]>();
  /** The gate's verdict on a view not judged on load. */
  judge: (project: ResolvedProject) => GateState = () => NOT_GATED;
  /** Merges Descript made that may have damaged the project, until acknowledged. */
  warnings: MergeWarning[];
  readonly projectId: string;
  readonly name: string;
  /** every composition, whichever twin it plays */
  readonly compNames: string[];
  /** the source mics of the sequence it was opened in */
  readonly srcNames: string[];
  /** a track's media ref → its decoded file; edits move taus, never files */
  readonly pcmByTrack: ReadonlyMap<string, string>;
  private readonly twins: boolean;

  constructor(
    /** never changed in place: a new head is a new document, so the same object is the same content */
    public doc: DescriptDocument,
    private readonly number: () => number,
    o: Pick<Session, "projectId" | "name" | "compNames" | "srcNames" | "pcmByTrack" | "warnings"> & {
      opening: { name: string; scope?: SequenceScope; problem?: string; project: ResolvedProject };
    },
  ) {
    this.projectId = o.projectId;
    this.name = o.name;
    this.compNames = o.compNames;
    this.srcNames = o.srcNames;
    this.pcmByTrack = o.pcmByTrack;
    this.warnings = o.warnings;
    this.twins = twinGroups(doc).length > 0;
    this.seq = number();
    const view = new View(this, o.opening.scope, o.opening.project);
    this.views.set(keyOf(view.scope), view);
    this.open = { view, name: o.opening.name, problem: o.opening.problem ?? null };
    this.onScreen = o.opening.name;
  }

  /** The head's number. Only ever grows, over loads of the project too: a page takes a lower one for old news. */
  seq: number;

  /** The composition a page showed last: said, and nothing goes by it. */
  onScreen: string;

  hash(): string {
    return (this.headHash ??= hashDoc(this.doc));
  }

  /** Which document it is, as the pages are told. */
  head(): HeadRef {
    return { projectId: this.projectId, seq: this.seq, hash: this.hash() };
  }

  /** What a request that names no composition is about: the one opened last. */
  get shown(): Place {
    return this.open;
  }

  /** Where `comp` is worked in; none, or one the project does not have: as `shown`. */
  at(comp?: string | null): Place {
    if (!comp) return this.open;
    const name = this.twins ? pickCompByName(this.compNames.map((n) => ({ name: n })), comp)?.name : undefined;
    if (!name) return { ...this.open, name: comp };
    const { scope, problem } = compositionScope(this.doc, name);
    const key = keyOf(scope);
    const view = this.views.get(key) ?? new View(this, scope);
    this.views.set(key, view);
    return { view, name: comp, problem: problem ?? null };
  }

  /** Over twins, `comp` is the composition shown from here on: a request that names none is then about it. */
  show(comp: string): Place {
    const place = this.at(comp);
    if (this.twins && place.view.comp(comp)) {
      const moved = place.name !== this.open.name;
      this.open = place;
      if (moved) console.log(`   twins: working in the sequence "${comp}" plays${place.problem ? ` (⚠ ${place.problem})` : ""}`);
    }
    return place;
  }

  /** The one way the head moves. `by`: the view that moved it, resolved at once, so that a document it cannot
   *  hold throws before anything has changed; the others follow when asked. */
  move(target: DescriptDocument, by: View = this.open.view): void {
    const next = by.resolve(target);
    this.doc = next.doc;
    this.seq = this.number();
    this.headHash = null;
    for (const v of this.views.values()) v.replies.clear();
    by.hold(next);
  }

  /** The view whose sequence `ref` is: the one `comp` is worked in (none named: the shown one) when it is
   *  there, else another. A ref no view has, or none: the first. */
  viewOf(ref: string | null | undefined, comp?: string | null): View {
    const own = this.at(comp).view;
    if (!ref) return own;
    const has = (v: View) => v.sources.refSources.has(ref);
    if (has(own)) return own;
    return [...this.views.values()].find(has) ?? own;
  }

  /** The tracks a ref plays: none for one nobody has a file of. No ref: the tracks of `view`'s main sequence. */
  sourcesFor(ref: string | null | undefined, view: View = this.viewOf(ref)): TrackSource[] {
    return ref ? (view.sources.refSources.get(ref) ?? this.standalone.get(ref) ?? []) : view.sources.trackSources;
  }

  /** Decode the files of the standalone refs `comp` plays, its music too. One that cannot be had is left out: it is silent,
   *  and asked for again the next time. */
  async sourceRefs(view: View, comp: ResolvedComposition, pcmOf: (guid: string) => Promise<string>): Promise<void> {
    let n = 0;
    for (const refId of [...comp.taus.map((t) => t.audioSegment?.mediaRefId), ...musicLayers(view.project.doc, comp).map((l) => l.ref)]) {
      if (!refId || this.standalone.has(refId) || view.sources.refSources.has(refId)) continue;
      const guid = view.project.mediaRefById.get(refId)?.assetGuid;
      if (!guid) continue;
      try {
        this.standalone.set(refId, [{ path: await pcmOf(guid), taus: [] }]); // no taus: its offsets are the file's time
        n++;
      } catch {
        /* left out */
      }
    }
    if (n > 0) console.log(`   sourced ${n} standalone ref(s) for "${cname(comp)}"`);
  }
}

const keyOf = (scope: SequenceScope | undefined): string => JSON.stringify(scope?.sequenceRefIds ?? null);

/** The refusal (`OTHER_PROJECT`) of a request that names another project than the open one; null when it names
 *  this one, or none. Asked with nothing awaited between it and what the request does. */
export const elsewhere = (s: Session, projectId: string | undefined, what: string, asked?: string): ApiErrorBody | null =>
  projectId && projectId !== s.projectId
    ? { error: `${what} was made on another project than the one now open here ("${s.name}"): load the page again`, ...s.head(), otherProject: { asked: { id: projectId, name: asked }, loaded: { id: s.projectId, name: s.name } } }
    : null;

/** Numbers a project's heads for as long as the server runs, across loads. */
export function headNumbers(): (projectId: string) => () => number {
  const last = new Map<string, number>();
  return (id) => () => {
    const n = (last.get(id) ?? -1) + 1;
    last.set(id, n);
    return n;
  };
}

/** The composition to open a project on. `typed` (--comp) must name one: a miss is an error listing
 *  the names. `remembered` (last open here) may be gone since: then the default one opens. */
export interface OpenOn {
  typed?: string;
  remembered?: string;
}

/** A session, and where the project stood in the backend when it was read. */
export interface Opened {
  session: Session;
  headRef: string;
  serverIndex: number;
}

/** A decoded copy of an asset's audio. */
export const pcmOf = (backend: Pick<FstBackend, "audio">, projectId: string) => async (guid: string): Promise<string> =>
  decodeToCachedPcm(await backend.audio(projectId, guid));

/** Load a project and open it. `localFiles`: audio to draw in place of the project's own, by track name. */
export async function openSession(
  o: { backend: Pick<FstBackend, "load" | "mergeWarnings" | "audio">; numbers: ReturnType<typeof headNumbers> },
  projectId: string,
  on: OpenOn = {},
  localFiles: string[] = [],
): Promise<Opened> {
  const { doc, project: info, headRef, serverIndex } = await o.backend.load(projectId);
  const t0 = Date.now();
  const whole = resolveProject(doc);
  const t1 = Date.now();
  const all = whole.compositions;
  const start =
    (on.remembered ? pickCompByName(all, on.remembered) : null) ??
    (on.typed ? requireCompByName(all, on.typed) : (pickCompByName(all, undefined) ?? all[0]));
  const { scope, problem } = start ? compositionScope(whole.doc, cname(start)) : {};
  const project = scope ? resolveProject(whole.doc, { scope }) : whole;
  const t2 = Date.now();
  console.log(`   ⏱ load: resolve ${t1 - t0}ms · scoped resolve ${t2 - t1}ms`);
  const warnings = await o.backend.mergeWarnings(projectId, readMergeAcks(projectId));
  const t3 = Date.now();
  for (const w of warnings) console.log(`   ⚠ ${w.message}`);

  // The project's own audio, by asset, so that what is drawn is what Descript plays. Local files only when
  // given: read from a build's manifest, they once drew raw, unprocessed audio.
  const local = await Promise.all(localFiles.map(decodeToCachedPcm));
  const own = filesOfTracks(localFiles, project.tracks.map((tr) => tr.scene.name ?? tr.mediaRef.name ?? ""));
  const pcmByTrack = new Map<string, string>();
  for (const [i, tr] of project.tracks.entries()) {
    const at = own[i];
    const file = at !== null ? local[at] : (tr.mediaRef.assetGuid ? await pcmOf(o.backend, projectId)(tr.mediaRef.assetGuid).catch(() => null) : null);
    if (file) pcmByTrack.set(tr.mediaRef.id, file);
  }
  console.log(`   ⏱ load: merge warnings ${t3 - t2}ms · track audio ${Date.now() - t3}ms`);

  const session = new Session(whole.doc, o.numbers(projectId), {
    projectId,
    name: info.name,
    compNames: all.map(cname),
    srcNames: project.tracks.map((t, i) => {
      const at = own[i];
      return at !== null ? path.basename(localFiles[at]) : (t.scene.name ?? t.mediaRef.name ?? "track");
    }),
    pcmByTrack,
    warnings,
    opening: { name: start ? cname(start) : "", scope, problem, project },
  });
  const seqRefs = session.shown.view.sources.refSources.size;
  console.log(
    `   "${info.name}" — ${all.length} comps, ${pcmByTrack.size} main-source WAV(s), ${seqRefs} sequence ref(s) sourced (standalone refs load on demand)` +
      (pcmByTrack.size === 0 && seqRefs === 0 ? " (no audio)" : ""),
  );
  if (scope) console.log(`   twins: working in the sequence composition "${session.shown.name}" plays`);
  if (problem) console.log(`   ⚠ ${problem}`);
  if (start) await session.sourceRefs(session.shown.view, session.shown.view.comp(session.shown.name) ?? start, pcmOf(o.backend, projectId));
  return { session, headRef, serverIndex };
}

/** Which of the files given belongs to each track: the one with the track's name, then those no name
 *  claims, in the order given. Null for a track there is no file for. */
export function filesOfTracks(files: readonly string[], tracks: readonly string[]): (number | null)[] {
  const stem = (name: string) => path.basename(name).toLowerCase().replace(/\.(f32|wav|flac|m4a|mp3|aiff?)$/, "");
  const named = tracks.map((t) => (stem(t) ? files.findIndex((f) => stem(f) === stem(t)) : -1));
  const rest = files.map((_, i) => i).filter((i) => !named.includes(i));
  return named.map((i) => (i >= 0 ? i : (rest.shift() ?? null)));
}
