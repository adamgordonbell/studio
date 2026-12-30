/**
 * read-body.ts — a request body, read into what its route asks for.
 *
 * A body arrives untyped. Each route of the server (cli/fst/) reads it through one of these: the
 * parameter type names exactly the fields the route's contract (routes.ts) declares, so reading a
 * field the contract doesn't have is a compile error; the values are still checked here. A
 * `{ error }` return is the route's 400, message as the client sees it.
 *
 * Pure: the bytes and the JSON.parse are the server's.
 */

import { parseCompEditSpecs } from "../comp-edits.js";
import { pieceIn } from "./layout.js";
import { srcOf } from "../coordinate-clock.js";
import { asComp, asRef, asSeq, asTrack, type Clocked, type CompT, type SeqT } from "../clock-types.js";
import { asTrackName, asTrackRefId, trackById, trackByName, type TrackTarget } from "../id-types.js";
import { isRuleName, type RuleName } from "../lint/rule-names.js";
import { pickCompByName } from "../pick-comp.js";
import type { ResolvedProject } from "../types.js";
import { readDeed } from "./commands/read-deed.js";
import { deriveViewSegments } from "./derive-segments.js";
import { Place } from "../place.js";
import type {
  AbsorbBody,
  CutBody,
  CompEdit,
  CompEditsBody,
  DeleteRangeBody,
  EditCommon,
  EditPath,
  GapRef,
  GotoBody,
  IgnoreBody,
  InjectBody,
  MarkClearBody,
  MarkFeedbackBody,
  MergeBody,
  MusicBody,
  OnProject,
  RedactBody,
  RemovePoolBody,
  RemoveTausBody,
  RestoreBody,
  RevertBody,
  SilenceFillersBody,
  SpaceBody,
  SplitBody,
  SpreadBody,
  TrimBody,
  TrimSilenceBody,
} from "./routes.js";
import type { MusicChange } from "./music-edits.js";
import type { WriteRequest } from "./write-request.js";

/** A request body as received: the contract's field names, values not yet checked. */
type Raw<T> = { [K in T extends unknown ? keyof T : never]?: unknown };
export type Refusal = { error: string };
export const refused = <T extends object>(r: T | Refusal): r is Refusal => "error" in r;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
/** A body field read as text: strings as sent, numbers and booleans spelled out, anything else (missing, an object) the fallback. */
const text = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : fallback;
/** A number as the contract means it, else undefined. JSON has no NaN, so a client that worked one out
 *  sends null: never `Number(v)`, which reads null (and "", false, []) as 0. */
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** A list of ids, one or more; undefined when any is not one: what is left out would be reported as done. */
const idList = (v: unknown): string[] | undefined => {
  const ids: unknown[] = Array.isArray(v) ? v : [];
  return ids.length > 0 && ids.every((x) => typeof x === "string" && x !== "") ? (ids as string[]) : undefined;
};
const numPair = (v: unknown): [number, number] | undefined => {
  const [a, b] = Array.isArray(v) ? [finite(v[0]), finite(v[1])] : [];
  return a === undefined || b === undefined ? undefined : [a, b];
};
/** The two ends of a span, on the clock `on` names; undefined when either is missing or not a number. */
const span = <T extends Clocked>(s0: unknown, s1: unknown, on: (t: number) => T): [T, T] | undefined => {
  const p = numPair([s0, s1]);
  return p && [on(p[0]), on(p[1])];
};

/** A row's place on the tracks, sent back as /lint gave it: track name → [start, end] on that track's clock. */
const placeIn = (v: unknown): Place | undefined => {
  if (v === null || typeof v !== "object") return undefined;
  const out: Place = {};
  for (const [name, span] of Object.entries(v)) {
    const p = numPair(span);
    if (p) out[asTrackName(name)] = [asTrack(p[0]), asTrack(p[1])];
  }
  return Object.keys(out).length ? out : undefined;
};

/** The one of `values` that `v` is; undefined for anything else, left out or not. */
const oneOf = <T extends string>(v: unknown, ...values: T[]): T | undefined => values.find((x) => x === v);

const readMaker = (v: unknown): EditCommon["maker"] => {
  if (v === "editor") return v;
  const { command, run } = (typeof v === "object" && v !== null ? v : {}) as { command?: unknown; run?: unknown }, name = nonEmpty(command), id = nonEmpty(run);
  return name === undefined || (run !== undefined && id === undefined) ? undefined : { command: name, ...(id === undefined ? {} : { run: id }) };
};

/** The fields every write may carry. Each says which document or composition the write is for, so one that
 *  is there and makes no sense is refused: read as left out, the write would be made without that check. */
export const readEditCommon = (b: Raw<EditCommon>): EditCommon | Refusal => {
  const common = {
    baseSeq: finite(b.baseSeq), comp: nonEmpty(b.comp), projectId: nonEmpty(b.projectId), id: nonEmpty(b.id), base: nonEmpty(b.base), left: nonEmpty(b.left), undoes: nonEmpty(b.undoes), after: nonEmpty(b.after),
    does: readDeed(b.does), maker: readMaker(b.maker), needs: Array.isArray(b.needs) && b.needs.length === 0 ? [] : idList(b.needs),
  };
  for (const k of ["baseSeq", "comp", "projectId", "id", "base", "left", "undoes", "after", "does", "needs", "maker"] as const)
    if (b[k] !== undefined && common[k] === undefined) return { error: `an edit needs its ${k} to be ${{ baseSeq: "a number", does: "an edit by its tape", needs: "a list of ids", maker: "the editor or a command" }[k as string] ?? "a name"} when given` };
  if (common.id === undefined && (common.base ?? common.does ?? common.needs ?? common.after ?? common.undoes) !== undefined) return { error: "an edit that may be sent again needs its id" };
  return { ...common, defer: b.defer === true };
};

// The write routes' readers: body → the WriteRequest it asks for. Nothing that decides what is edited has a
// default: the edge, the composition, the clock, the band and the scope are refused when they are missing or
// not one there is.

/** /edit/trim. The UI sends the new edge in the clip's ref coordinate (toSrcTime); a
 *  composition-time (toCompTime) is accepted too, mapped through the targeted segment. */
const readTrim = (b: Raw<TrimBody>, project: ResolvedProject): WriteRequest | Refusal => {
  const comp = nonEmpty(b.comp);
  const tauId = text(b.tauId);
  const edge = oneOf(b.edge, "start", "end");
  const toCompTime = finite(b.toCompTime);
  let toSrcTime = finite(b.toSrcTime);
  if (b.toSrcTime !== undefined && b.toCompTime !== undefined) return { error: "trim needs one of toSrcTime and toCompTime, not both" };
  if (toSrcTime === undefined && toCompTime !== undefined && comp) {
    const rc = pickCompByName(project.compositions, comp);
    const seg = rc && deriveViewSegments(rc, { threshold: 5 }).find((s) => s.type === "kept" && s.tauId === tauId);
    if (seg && seg.type === "kept") {
      toSrcTime = srcOf(pieceIn(seg), asComp(toCompTime));
    }
  }
  if (!comp || !tauId || !edge || toSrcTime === undefined) return { error: "trim needs {comp, tauId, edge: start|end, toSrcTime|toCompTime}" };
  return { kind: "edit", edit: { op: "trim", comp, tauId, edge, toSrcTime: asRef(toSrcTime) } }; // the /edit/trim contract: the clip's own clock
};

/** /edit/cut: excise an interior span (a free-standing filler) from a comp clip. tauId is a hint
 *  only — cuts queue behind other edits, so the clip is re-resolved by span at apply time (see
 *  CutSpec.tauId). refId is the span's clock (the row's clip ref) — keeps the span fallback on its
 *  own sequence when the comp plays from two (CutSpec.refId). */
export const readCut = (b: Raw<CutBody>): WriteRequest | Refusal => {
  const at = span(b.s0, b.s1, asRef); // the /edit/cut contract: the clip's own clock
  const comp = nonEmpty(b.comp);
  if (!comp || !at) return { error: "cut needs {comp, s0, s1}" };
  return { kind: "edit", edit: { op: "cut", comp, tauId: nonEmpty(b.tauId), refId: nonEmpty(b.refId), s0: at[0], s1: at[1] } };
};

/** /edit/merge: collapse a contiguous run to one tau (tau-contiguous-split's resolve). Only the
 *  run HEAD is sent: extent is re-derived from the live comp at apply time, so a row that has since
 *  widened merges the whole run, and a row whose seam is gone throws rather than merging something
 *  adjacent. */
const readMerge = (b: Raw<MergeBody>): WriteRequest | Refusal => {
  const headTauId = text(b.headTauId);
  const comp = nonEmpty(b.comp);
  if (!comp || !headTauId) return { error: "merge needs {comp, headTauId}" };
  return { kind: "edit", edit: { op: "merge", comp, headTauId } };
};

/** /edit/remove-taus: batch delete whole clips by id (the tau-suspect-sliver "Remove all"). Ids
 *  only: the caller has been removing rows one at a time, so any comp time it could send is stale
 *  by construction. Already-gone ids are skipped by the builder, so a partly-done list still
 *  applies. */
const readRemoveTaus = (b: Raw<RemoveTausBody>): WriteRequest | Refusal => {
  const tauIds = idList(b.tauIds);
  const comp = nonEmpty(b.comp);
  if (!comp || !tauIds) return { error: "remove-taus needs {comp, tauIds: [string, …]}" };
  return { kind: "edit", edit: { op: "remove-taus", comp, tauIds } };
};

/** /edit/absorb: dissolve a sliver into a neighbour (the length-PRESERVING tau-suspect-sliver
 *  resolve). The client posts the offer /lint computed — the two silence gates live there, next to
 *  the labeling, and are not re-run here. The builder still refuses a stale offer: both taus must
 *  still be live clips, and the trim's own outward bound is evaluated against the current comp. */
const readAbsorb = (b: Raw<AbsorbBody>): WriteRequest | Refusal => {
  const sliverTauId = text(b.sliverTauId);
  const tauId = text(b.tauId);
  const comp = nonEmpty(b.comp);
  const edge = oneOf(b.edge, "start", "end");
  const toSrcTime = finite(b.toSrcTime);
  if (!comp || !sliverTauId || !tauId || !edge || toSrcTime === undefined)
    return { error: "absorb needs {comp, sliverTauId, tauId, edge: start|end, toSrcTime}" };
  return { kind: "edit", edit: { op: "absorb", comp, sliverTauId, tauId, edge, toSrcTime: asRef(toSrcTime) } }; // the row's absorb offer, sent back
};

/** /edit/space: the space at one join, set to a length: one there is by its clip, a new one by the clip after it. */
const readSpace = (b: Raw<SpaceBody>): WriteRequest | Refusal => {
  const comp = nonEmpty(b.comp);
  const [gap, before] = [nonEmpty(b.gap), nonEmpty(b.before)];
  const at = gap ? { gap } : before ? { before } : undefined;
  const seconds = finite(b.seconds);
  if (!comp || !at || (gap && before) || seconds === undefined || seconds < 0) return { error: "space needs {comp, one of gap|before, seconds from 0}" };
  return { kind: "edit", edit: { op: "space", comp, at, seconds } };
};

/** /edit/split: one clip made two where the recording is at toSrcTime, with or without space between them. */
const readSplit = (b: Raw<SplitBody>): WriteRequest | Refusal => {
  const comp = nonEmpty(b.comp);
  const tauId = text(b.tauId);
  const toSrcTime = finite(b.toSrcTime);
  const space = finite(b.space);
  if (!comp || !tauId || toSrcTime === undefined || (b.space !== undefined && (space === undefined || space < 0))) return { error: "split needs {comp, tauId, toSrcTime}, and space in seconds when given" };
  return { kind: "edit", edit: { op: "split", comp, tauId, toSrcTime: asRef(toSrcTime), ...(space ? { space } : {}) } }; // the /edit/split contract: the clip's own clock
};

/** The track a body names. A name typed or sent in any case is the track's (`TrackName` is lowercased). */
const readTrack = (v: unknown): TrackTarget | undefined => {
  const t = typeof v === "object" && v !== null ? (v as Raw<TrackTarget>) : {};
  const [id, name] = [nonEmpty(t.id), nonEmpty(t.name)];
  if (t.by === "mediaRef") return id ? trackById(asTrackRefId(id)) : undefined;
  return t.by === "name" && name ? trackByName(asTrackName(name.toLowerCase())) : undefined;
};
/** A track and the span on it, on the clock the route reads it on. */
interface TrackSpan<T extends Clocked> {
  track: TrackTarget;
  s0: T;
  s1: T;
}
const readTrackSpan = <T extends Clocked>(b: Raw<RedactBody> & Raw<RestoreBody>, op: "redact" | "restore", on: (t: number) => T): TrackSpan<T> | Refusal => {
  const at = span(b.s0, b.s1, on);
  const track = readTrack(b.track);
  if (!at || !track) return { error: `${op} needs {track, s0, s1}, its track by name or mediaRef` };
  return { track, s0: at[0], s1: at[1] };
};
/** /edit/redact: silence one track over [s0,s1] (the bleeding-word span). The source-panel cut-line
 *  drag sends sequence time, the lint mute row the track's own (RedactSpec says what each does). */
const readRedact = (b: Raw<RedactBody>): WriteRequest | Refusal => {
  const clock = oneOf(b.clock, "track", "seq");
  if (!clock) return { error: "redact needs its clock: track|seq" };
  if (clock === "seq") {
    const t = readTrackSpan(b, "redact", asSeq);
    return refused(t) ? t : { kind: "edit", edit: { op: "redact", clock, ...t } };
  }
  const t = readTrackSpan(b, "redact", asTrack);
  return refused(t) ? t : { kind: "edit", edit: { op: "redact", clock, ...t } };
};
/** /edit/music: what Music mode does to a bed (lib/fst/music-edits.ts). */
const readMusic = (b: Raw<MusicBody>): WriteRequest | Refusal => {
  const comp = nonEmpty(b.comp), change = readMusicChange(b.change), bed = change?.do === "space" && Array.isArray(b.bed) && !b.bed.length ? [] : idList(b.bed);
  if (!comp || !bed || !change) return { error: "music needs {comp, bed: [scene ids], change: {do: move, to} | {do: level, by} | {do: length, by, edge} | {do: space, clip, by}}" };
  return { kind: "edit", edit: { op: "music", comp, bed, change } };
};
function readMusicChange(v: unknown): MusicChange | undefined {
  const c = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const what = oneOf(c.do, "move", "level", "length", "space"), n = finite(what === "move" ? c.to : c.by), edge = oneOf(c.edge, "start", "end");
  if (n === undefined) return undefined;
  if (what === "move") return { do: what, to: asComp(n) };
  if (what === "level") return { do: what, by: n };
  if (what === "space") {
    const clip = nonEmpty(c.clip);
    return clip !== undefined ? { do: what, clip, by: n } : undefined;
  }
  return what && edge ? { do: what, by: n, edge } : undefined;
}
/** /edit/restore: inverse of redact — bring back part of a silenced span (SEQUENCE time always:
 *  it's only ever the source-panel removed-band drag). */
const readRestore = (b: Raw<RestoreBody>): WriteRequest | Refusal => {
  const t = readTrackSpan(b, "restore", asSeq);
  return refused(t) ? t : { kind: "edit", edit: { op: "restore", ...t } };
};

const readRemovePool = (b: Raw<RemovePoolBody>): WriteRequest | Refusal => {
  const pool = text(b.pool);
  if (pool !== "auto" && pool !== "seam-safe" && pool !== "word-safe" && pool !== "near-word" && pool !== "default")
    return { error: `remove-pool needs {pool: default|auto|seam-safe|word-safe|near-word}, got "${pool}"` };
  // conf restricts the batch to one confidence band — the UI sends it when a
  // conf chip is active, so the cut matches the rows on screen exactly.
  // "low" is the supervised opt-in: the owner reviewed the low band and
  // Ignored the keepers; without it low-conf hits never batch-cut.
  const conf = oneOf(b.conf, "high", "rescued", "low", "pool");
  if (!conf) return { error: "remove-pool needs conf: high|rescued|low, or pool for the bands the pool takes" };
  const comp = nonEmpty(b.comp);
  if (!comp) return { error: "remove-pool needs {comp}" };
  return { kind: "remove-pool", comp, pool, conf };
};

/** /edit/comp: the list is read as the command reads its file, and refused whole. */
const readCompEdits = (b: Raw<CompEditsBody>): WriteRequest | Refusal => {
  const comp = nonEmpty(b.comp);
  if (!comp || !Array.isArray(b.edits) || b.edits.length === 0) return { error: "edit-comp needs {comp, edits: [{op, …}, …]}" };
  try {
    return { kind: "edit-comp", comp, specs: parseCompEditSpecs(b.edits), ...(b.byIndex === true ? { byIndex: true } : {}) };
  } catch (e) {
    return { error: (e as Error).message };
  }
};

/** /edit/silence-fillers: each span names its track and is on that track's own clock. */
const readSilenceFillers = (b: Raw<SilenceFillersBody>): WriteRequest | Refusal => {
  const list: unknown[] = Array.isArray(b.spans) ? b.spans : [];
  const spans = list.flatMap((x) => {
    const { track, s0, s1 } = (typeof x === "object" && x !== null ? x : {}) as Raw<SilenceFillersBody["spans"][number]>;
    const on = readTrack(track), at = span(s0, s1, asTrack);
    return on && at && at[1] > at[0] ? [{ track: on, s0: at[0], s1: at[1] }] : [];
  });
  // one left out would be reported as done
  if (spans.length === 0 || spans.length < list.length) return { error: "silence-fillers needs {spans: [{track, s0, s1}, …]}, each track by name or mediaRef" };
  return { kind: "silence-fillers", spans };
};

const readSpread = (b: Raw<SpreadBody>): WriteRequest | Refusal => {
  const first = text(b.first);
  const second = text(b.second);
  const at = span(b.s0, b.s1, asSeq); // the /edit/spread contract: a sequence-time span
  if (!first || !second || !at) return { error: "spread needs {first, second, s0, s1} (sequence-clock span)" };
  // Optional: the graze (tight-seam) resolve button sends the true collision
  // magnitude so a WIDE span doesn't inflate d past the priced minor value, and
  // the pad-to-target gap so the applied gap lands where priced. Crosstalk omits
  // both → computeSpreadEdits defaults overlap to s1−s0 and gap to TURN_GAP.
  const overlap = finite(b.overlap);
  const gap = finite(b.gap);
  if ((b.overlap != null && overlap === undefined) || (b.gap != null && gap === undefined)) return { error: "spread needs overlap and gap to be numbers when given" };
  return {
    kind: "spread",
    spread: {
      first,
      second,
      s0: at[0],
      s1: at[1],
      ...(overlap !== undefined ? { overlap } : {}),
      ...(gap !== undefined ? { gap } : {}),
    },
  };
};

/** /edit/delete-range: clips of a composition, or the sound of one track; `kind` says which. */
const readDeleteRange = (b: Raw<DeleteRangeBody>): WriteRequest | Refusal => {
  const kind = oneOf(b.kind, "comp", "track");
  if (!kind) return { error: "delete-range needs its kind: comp|track" };
  if (kind === "track") {
    const track = readTrack(b.track);
    const at = span(b.s0, b.s1, asSeq); // a lane selection: sequence time
    if (!track || !at || !(at[1] > at[0])) return { error: "delete-range (track) needs {track, s0, s1} (sequence time)" };
    return { kind: "silence-range", range: { track, s0: at[0], s1: at[1] } };
  }
  const comp = nonEmpty(b.comp);
  const at = span(b.t0, b.t1, asComp); // a fold selection: composition time
  if (!comp || !at || !(at[1] > at[0])) return { error: "delete-range (comp) needs {comp, t0, t1} (composition time)" };
  return { kind: "delete-range", range: { comp, t0: at[0], t1: at[1] } };
};

const readRevert = (b: Raw<RevertBody>): WriteRequest | Refusal => {
  if (b.run !== undefined) {
    const run = nonEmpty(b.run);
    return run && b.id === undefined && b.with === undefined ? { kind: "revert", run } : { error: "revert needs {run} (a run's id), and nothing beside it, or {id}" };
  }
  const id = str(b.id) ?? "", more = b.with === undefined ? undefined : idList(b.with);
  if (!id || (b.with !== undefined && !more)) return { error: "revert needs {id} (an action-log entry id), and `with` to be more of them when given" };
  return { kind: "revert", id, ...(more ? { with: more } : {}) };
};

/** /edit/trim-silence: one row's gap, or every gap of the comp; the body says which. */
const readTrimSilence = (b: Raw<TrimSilenceBody>): WriteRequest | Refusal => {
  const comp = nonEmpty(b.comp);
  if (!comp) return { error: "trim-silence needs {comp}" };
  const scope = oneOf(b.scope, "all", "span", "list");
  if (!scope) return { error: "trim-silence needs its scope: all|span|list" };
  if (scope === "all") return { kind: "trim-silence", comp, gaps: { scope } };
  if (scope === "span") {
    const gap = readGap(b);
    return gap ? { kind: "trim-silence", comp, gaps: { scope, ...gap } } : { error: "trim-silence (span) needs {s0, s1}" };
  }
  const list: unknown[] = Array.isArray(b.gaps) ? b.gaps : [], gaps = list.flatMap((g) => (typeof g === "object" && g !== null ? readGap(g) ?? [] : []));
  // one left out would be reported as done
  if (gaps.length === 0 || gaps.length < list.length) return { error: "trim-silence (list) needs {gaps: [{s0, s1, run, raw}, …]}" };
  return { kind: "trim-silence", comp, gaps: { scope, gaps } };
};
const readGap = (b: Raw<GapRef>): GapRef | undefined => {
  const [s0, s1] = [finite(b.s0), finite(b.s1)];
  return s0 === undefined || s1 === undefined ? undefined : { s0, s1, run: numPair(b.run), raw: placeIn(b.raw) };
};

/** The write routes that carry an edit in their body. */
export type EditBodyPath = Exclude<EditPath, "/undo" | "/redo">;
/** Each with its reader. */
export const EDIT_READERS: Record<
  EditBodyPath,
  (b: Record<string, unknown>, project: ResolvedProject) => WriteRequest | Refusal
> = {
  "/edit/trim": readTrim,
  "/edit/cut": readCut,
  "/edit/merge": readMerge,
  "/edit/remove-taus": readRemoveTaus,
  "/edit/absorb": readAbsorb,
  "/edit/space": readSpace,
  "/edit/split": readSplit,
  "/edit/music": readMusic,
  "/edit/redact": readRedact,
  "/edit/restore": readRestore,
  "/edit/remove-pool": readRemovePool,
  "/edit/silence-fillers": readSilenceFillers,
  "/edit/spread": readSpread,
  "/edit/delete-range": readDeleteRange,
  "/edit/revert": readRevert,
  "/edit/comp": readCompEdits,
  "/edit/repair": () => ({ kind: "repair" }),
  "/edit/resolve-slivers": (b: Raw<CompEdit>) => {
    const comp = nonEmpty(b.comp);
    return comp ? { kind: "resolve-slivers", comp } : { error: "resolve-slivers needs {comp}" };
  },
  "/edit/trim-silence": readTrimSilence,
};
export const isEditPath = (p: string): p is EditPath => p === "/undo" || p === "/redo" || Object.hasOwn(EDIT_READERS, p);

/** Whose review files a body is about. */
export const readOnProject = (b: Raw<OnProject>): OnProject | Refusal => {
  const projectId = nonEmpty(b.projectId);
  return projectId ? { projectId, baseSeq: finite(b.baseSeq) } : { error: "this needs the projectId it is about" };
};

/** Where a page is asked to go, on the clock it was asked in. */
export type GotoAsked = Pick<GotoBody, "comp" | "projectId"> & ({ t: CompT; seq?: undefined } | { seq: SeqT; t?: undefined });
/** /goto, by its body or its query. */
export const readGoto = (b: Raw<GotoBody>): GotoAsked | Refusal => {
  const [t, seq] = [finite(b.t), finite(b.seq)];
  const to = { comp: nonEmpty(b.comp), projectId: nonEmpty(b.projectId) };
  if (t !== undefined && b.seq === undefined) return { ...to, t: asComp(t) };
  if (seq !== undefined && b.t === undefined) return { ...to, seq: asSeq(seq) };
  return { error: "goto needs one of t (composition time) and seq (sequence time), in seconds" };
};

/** /ignore, /unignore. `rule` must be a lint rule (a review mark's `mark-<set>` is refused). */
export const readIgnore = (b: Raw<IgnoreBody>): { rule: RuleName; s0: number; s1: number; speaker?: string; run?: [number, number]; cutEdge?: "start" | "end"; raw?: Place; text?: string; comp?: string } | Refusal => {
  const rule = isRuleName(b.rule) ? b.rule : undefined;
  const [s0, s1] = [finite(b.s0), finite(b.s1)];
  if (!rule || s0 === undefined || s1 === undefined) return { error: "ignore needs {rule, s0, s1}" };
  // Stable word-run span (tau-filler) — the drift-proof veto identity, in the
  // same raw label frame as s0/s1. Recorded so a later two-signal seam upgrade
  // can't slip the veto (see lib/fst/finding-id.ts).
  return { rule, s0, s1, speaker: str(b.speaker), run: numPair(b.run), cutEdge: b.cutEdge === "start" || b.cutEdge === "end" ? b.cutEdge : undefined, raw: placeIn(b.raw), text: str(b.text), comp: str(b.comp) };
};

export const readMarkFeedback = (b: Raw<MarkFeedbackBody>): MarkFeedbackBody => ({
  set: text(b.set),
  id: text(b.id),
  choices: Array.isArray(b.choices) ? b.choices.filter((c): c is string => typeof c === "string") : undefined,
  verdict: str(b.verdict),
  note: str(b.note),
});

export const readMarkClear = (b: Raw<MarkClearBody>): MarkClearBody => ({ set: text(b.set) });

export const readInject = (b: Raw<InjectBody>): InjectBody => ({
  rejectPersists: finite(b.rejectPersists),
  failPersists: finite(b.failPersists),
  persistDelayMs: finite(b.persistDelayMs),
  moveHead: b.moveHead === true,
  breakSaves: finite(b.breakSaves),
  failChecks: finite(b.failChecks),
});
