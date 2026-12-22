/**
 * read-body.ts — a request body, read into what its route asks for.
 *
 * A body arrives untyped. Each route of cli/fst-serve.ts reads it through one of these: the
 * parameter type names exactly the fields the route's contract (routes.ts) declares, so reading a
 * field the contract doesn't have is a compile error; the values are still checked here. A
 * `{ error }` return is the route's 400, message as the client sees it.
 *
 * Pure: the bytes and the JSON.parse are the server's.
 */

import { asComp, asRef, asSeq, asTrack } from "../clock-types.js";
import { asTrackName, asTrackRefId, type TrackRefId } from "../id-types.js";
import { isRuleName, type RuleName } from "../lint/rule-names.js";
import { pickCompByName } from "../pick-comp.js";
import type { ResolvedProject } from "../types.js";
import { deriveViewSegments } from "./derive-segments.js";
import type { RawSpans } from "./finding-id.js";
import type {
  AbsorbBody,
  CutBody,
  DeleteRangeCompBody,
  DeleteRangeTrackBody,
  EditCommon,
  EditPath,
  IgnoreBody,
  InjectBody,
  MarkClearBody,
  MarkFeedbackBody,
  MergeBody,
  RedactBody,
  RemovePoolBody,
  RemoveTausBody,
  RestoreBody,
  RevertBody,
  SpreadBody,
  TrimBody,
  TrimSilenceBody,
} from "./routes.js";
import type { WriteRequest } from "./write-request.js";

/** A request body as received: the contract's field names, values not yet checked. */
type Raw<T> = { [K in keyof T]?: unknown };
export type Refusal = { error: string };
export const refused = <T extends object>(r: T | Refusal): r is Refusal => "error" in r;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
/** A body field read as text: strings as sent, numbers and booleans spelled out, anything else (missing, an object) the fallback. */
const text = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : fallback;
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const numPair = (v: unknown): [number, number] | undefined =>
  Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "number" ? [v[0], v[1]] : undefined;

/** A row's place on the tracks, sent back as /lint gave it: track name → [start, end] on that track's clock. */
const rawSpansIn = (v: unknown): RawSpans | undefined => {
  if (v === null || typeof v !== "object") return undefined;
  const out: RawSpans = {};
  for (const [name, span] of Object.entries(v)) {
    const p = numPair(span);
    if (p) out[asTrackName(name)] = [asTrack(p[0]), asTrack(p[1])];
  }
  return Object.keys(out).length ? out : undefined;
};

export const readEditCommon = (b: Raw<EditCommon>): EditCommon => ({ baseSeq: num(b.baseSeq), comp: str(b.comp), defer: b.defer === true });

// The write routes' readers: body → the WriteRequest it asks for. `defComp` is the comp a body
// that names none means.

/** /edit/trim. The UI sends the new edge in the clip's ref coordinate (toSrcTime); a
 *  composition-time (toCompTime) is accepted too, mapped through the targeted segment. */
const readTrim = (b: Raw<TrimBody>, defComp: string, project: ResolvedProject): WriteRequest | Refusal => {
  const comp = text(b.comp, defComp);
  const tauId = text(b.tauId);
  const toCompTime = num(b.toCompTime);
  let toSrcTime = num(b.toSrcTime) ?? NaN;
  if (Number.isNaN(toSrcTime) && toCompTime !== undefined) {
    const rc = pickCompByName(project.compositions, comp);
    const seg = rc && deriveViewSegments(rc, { threshold: 5 }).find((s) => s.type === "kept" && s.tauId === tauId);
    if (seg && seg.type === "kept") {
      toSrcTime = seg.sourceStart + (toCompTime - seg.outStart) * seg.speed;
    }
  }
  if (!tauId || Number.isNaN(toSrcTime)) return { error: "trim needs {comp, tauId, edge, toSrcTime|toCompTime}" };
  return { kind: "edit", edit: { op: "trim", comp, tauId, edge: b.edge === "start" ? "start" : "end", toSrcTime: asRef(toSrcTime) } }; // the /edit/trim contract: the clip's own clock
};

/** /edit/cut: excise an interior span (a free-standing filler) from a comp clip. tauId is a hint
 *  only — cuts queue behind other edits, so the clip is re-resolved by span at apply time (see
 *  CutSpec.tauId). refId is the span's clock (the row's clip ref) — keeps the span fallback on its
 *  own sequence when the comp plays from two (CutSpec.refId). */
const readCut = (b: Raw<CutBody>, defComp: string): WriteRequest | Refusal => {
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  if (Number.isNaN(s0) || Number.isNaN(s1)) return { error: "cut needs {comp, s0, s1}" };
  // the /edit/cut contract: the clip's own clock
  return { kind: "edit", edit: { op: "cut", comp: text(b.comp, defComp), tauId: nonEmpty(b.tauId), refId: nonEmpty(b.refId), s0: asRef(s0), s1: asRef(s1) } };
};

/** /edit/merge: collapse a contiguous run to one tau (tau-contiguous-split's resolve). Only the
 *  run HEAD is sent: extent is re-derived from the live comp at apply time, so a row that has since
 *  widened merges the whole run, and a row whose seam is gone throws rather than merging something
 *  adjacent. */
const readMerge = (b: Raw<MergeBody>, defComp: string): WriteRequest | Refusal => {
  const headTauId = text(b.headTauId);
  if (!headTauId) return { error: "merge needs {comp, headTauId}" };
  return { kind: "edit", edit: { op: "merge", comp: text(b.comp, defComp), headTauId } };
};

/** /edit/remove-taus: batch delete whole clips by id (the tau-suspect-sliver "Remove all"). Ids
 *  only: the caller has been removing rows one at a time, so any comp time it could send is stale
 *  by construction. Already-gone ids are skipped by the builder, so a partly-done list still
 *  applies. */
const readRemoveTaus = (b: Raw<RemoveTausBody>, defComp: string): WriteRequest | Refusal => {
  const tauIds = Array.isArray(b.tauIds) ? b.tauIds.filter((t: unknown): t is string => typeof t === "string" && t !== "") : [];
  if (tauIds.length === 0) return { error: "remove-taus needs {comp, tauIds: [string, …]}" };
  return { kind: "edit", edit: { op: "remove-taus", comp: text(b.comp, defComp), tauIds } };
};

/** /edit/absorb: dissolve a sliver into a neighbour (the length-PRESERVING tau-suspect-sliver
 *  resolve). The client posts the offer /lint computed — the two silence gates live there, next to
 *  the labeling, and are not re-run here. The builder still refuses a stale offer: both taus must
 *  still be live clips, and the trim's own outward bound is evaluated against the current comp. */
const readAbsorb = (b: Raw<AbsorbBody>, defComp: string): WriteRequest | Refusal => {
  const sliverTauId = text(b.sliverTauId);
  const tauId = text(b.tauId);
  const edge = b.edge === "start" ? "start" : b.edge === "end" ? "end" : null;
  const toSrcTime = Number(b.toSrcTime);
  if (!sliverTauId || !tauId || !edge || !Number.isFinite(toSrcTime))
    return { error: "absorb needs {comp, sliverTauId, tauId, edge, toSrcTime}" };
  return { kind: "edit", edit: { op: "absorb", comp: text(b.comp, defComp), sliverTauId, tauId, edge, toSrcTime: asRef(toSrcTime) } }; // the row's absorb offer, sent back
};

/** A redact/restore target: the voice name (`speaker`, alias `track`) and/or the track's
 *  mediaRef id (`ref`, alias `trackMediaRefId`), and the span. */
interface TrackSpan {
  speaker?: string;
  trackMediaRefId?: TrackRefId;
  s0: number;
  s1: number;
}
const readTrackSpan = (b: Raw<RedactBody> & Raw<RestoreBody>, op: "redact" | "restore"): TrackSpan | Refusal => {
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  const speaker = str(b.speaker) ?? str(b.track);
  const refId = str(b.ref) ?? str(b.trackMediaRefId);
  const trackMediaRefId = refId == null ? undefined : asTrackRefId(refId);
  if (Number.isNaN(s0) || Number.isNaN(s1) || (!speaker && !trackMediaRefId)) return { error: `${op} needs {speaker|ref, s0, s1}` };
  return { speaker, trackMediaRefId, s0, s1 };
};
/** /edit/redact: silence one track over [s0,s1] (the bleeding-word span). The source-panel cut-line
 *  drag sends SEQUENCE time (coord:"sequence"); the lint mute row sends source time (no coord).
 *  seqCoord makes the builder resolve the tau by sequence position — correct across
 *  spacers/offsets. */
const readRedact = (b: Raw<RedactBody>): WriteRequest | Refusal => {
  const t = readTrackSpan(b, "redact");
  if (refused(t)) return t;
  const { speaker, trackMediaRefId, s0, s1 } = t;
  const seqCoord = b.coord === "sequence";
  return {
    kind: "edit",
    edit: seqCoord
      ? { op: "redact", speaker, trackMediaRefId, s0: asSeq(s0), s1: asSeq(s1), seqCoord }
      : { op: "redact", speaker, trackMediaRefId, s0: asTrack(s0), s1: asTrack(s1), seqCoord },
  };
};
/** /edit/restore: inverse of redact — bring back part of a silenced span (SEQUENCE time always:
 *  it's only ever the source-panel removed-band drag). */
const readRestore = (b: Raw<RestoreBody>): WriteRequest | Refusal => {
  const t = readTrackSpan(b, "restore");
  if (refused(t)) return t;
  return { kind: "edit", edit: { op: "restore", speaker: t.speaker, trackMediaRefId: t.trackMediaRefId, s0: asSeq(t.s0), s1: asSeq(t.s1) } };
};

const readRemovePool = (b: Raw<RemovePoolBody>, defComp: string): WriteRequest | Refusal => {
  const pool = text(b.pool);
  if (pool !== "auto" && pool !== "seam-safe" && pool !== "word-safe" && pool !== "near-word" && pool !== "default")
    return { error: `remove-pool needs {pool: default|auto|seam-safe|word-safe|near-word}, got "${pool}"` };
  // conf restricts the batch to one confidence band — the UI sends it when a
  // conf chip is active, so the cut matches the rows on screen exactly.
  // "low" is the supervised opt-in: the owner reviewed the low band and
  // Ignored the keepers; without it low-conf hits never batch-cut.
  const conf = b.conf === "high" || b.conf === "rescued" || b.conf === "low" ? b.conf : undefined;
  return { kind: "remove-pool", comp: text(b.comp, defComp), pool, conf };
};

const readSpread = (b: Raw<SpreadBody>): WriteRequest | Refusal => {
  const first = text(b.first);
  const second = text(b.second);
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  if (!first || !second || Number.isNaN(s0) || Number.isNaN(s1))
    return { error: "spread needs {first, second, s0, s1} (sequence-clock span)" };
  // Optional: the graze (tight-seam) resolve button sends the true collision
  // magnitude so a WIDE span doesn't inflate d past the priced minor value, and
  // the pad-to-target gap so the applied gap lands where priced. Crosstalk omits
  // both → computeSpreadEdits defaults overlap to s1−s0 and gap to TURN_GAP.
  const overlap = b.overlap == null ? undefined : Number(b.overlap);
  const gap = b.gap == null ? undefined : Number(b.gap);
  return {
    kind: "spread",
    spread: {
      first,
      second,
      s0: asSeq(s0), // the /edit/spread contract: a sequence-time span
      s1: asSeq(s1),
      ...(overlap != null && !Number.isNaN(overlap) ? { overlap } : {}),
      ...(gap != null && !Number.isNaN(gap) ? { gap } : {}),
    },
  };
};

/** /edit/delete-range: a speaker or ref makes it the track form, else the comp form. */
const readDeleteRange = (b: Raw<DeleteRangeCompBody> & Raw<DeleteRangeTrackBody>, defComp: string): WriteRequest | Refusal => {
  const speaker = str(b.speaker);
  const ref = str(b.ref);
  if (speaker || ref) {
    const s0 = Number(b.s0);
    const s1 = Number(b.s1);
    if (Number.isNaN(s0) || Number.isNaN(s1) || !(s1 > s0))
      return { error: "delete-range (track) needs {speaker|ref, s0, s1} (sequence time)" };
    return { kind: "silence-range", range: { speaker, trackMediaRefId: ref == null ? undefined : asTrackRefId(ref), s0: asSeq(s0), s1: asSeq(s1) } }; // a lane selection: sequence time
  }
  const t0 = Number(b.t0);
  const t1 = Number(b.t1);
  if (Number.isNaN(t0) || Number.isNaN(t1) || !(t1 > t0))
    return { error: "delete-range (comp) needs {comp, t0, t1} (composition time)" };
  return { kind: "delete-range", range: { comp: text(b.comp, defComp), t0: asComp(t0), t1: asComp(t1) } }; // a fold selection: composition time
};

const readRevert = (b: Raw<RevertBody>): WriteRequest | Refusal => {
  const id = str(b.id) ?? "";
  return id ? { kind: "revert", id } : { error: "revert needs {id} (an action-log entry id)" };
};

const readTrimSilence = (b: Raw<TrimSilenceBody>, defComp: string): WriteRequest => ({
  kind: "trim-silence",
  comp: text(b.comp, defComp),
  s0: num(b.s0),
  s1: num(b.s1),
  run: numPair(b.run),
  raw: rawSpansIn(b.raw),
});

/** The write routes that carry an edit in their body. */
export type EditBodyPath = Exclude<EditPath, "/undo" | "/redo">;
/** Each with its reader. */
export const EDIT_READERS: Record<
  EditBodyPath,
  (b: Record<string, unknown>, defComp: string, project: ResolvedProject) => WriteRequest | Refusal
> = {
  "/edit/trim": readTrim,
  "/edit/cut": readCut,
  "/edit/merge": readMerge,
  "/edit/remove-taus": readRemoveTaus,
  "/edit/absorb": readAbsorb,
  "/edit/redact": readRedact,
  "/edit/restore": readRestore,
  "/edit/remove-pool": readRemovePool,
  "/edit/spread": readSpread,
  "/edit/delete-range": readDeleteRange,
  "/edit/revert": readRevert,
  "/edit/resolve-slivers": (b, defComp) => ({ kind: "resolve-slivers", comp: text(b.comp, defComp) }),
  "/edit/trim-silence": readTrimSilence,
};
export const isEditPath = (p: string): p is EditPath => p === "/undo" || p === "/redo" || Object.hasOwn(EDIT_READERS, p);

/** /ignore, /unignore. `rule` must be a lint rule (a review mark's `mark-<set>` is refused). */
export const readIgnore = (b: Raw<IgnoreBody>): { rule: RuleName; s0: number; s1: number; speaker?: string; run?: [number, number]; text?: string; comp?: string } | Refusal => {
  const rule = isRuleName(b.rule) ? b.rule : undefined;
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  if (!rule || Number.isNaN(s0) || Number.isNaN(s1)) return { error: "ignore needs {rule, s0, s1}" };
  // Stable word-run span (tau-filler) — the drift-proof veto identity, in the
  // same raw label frame as s0/s1. Recorded so a later two-signal seam upgrade
  // can't slip the veto (see lib/fst/finding-id.ts).
  return { rule, s0, s1, speaker: str(b.speaker), run: numPair(b.run), text: str(b.text), comp: str(b.comp) };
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
  rejectPersists: num(b.rejectPersists),
  failPersists: num(b.failPersists),
  persistDelayMs: num(b.persistDelayMs),
  moveHead: b.moveHead === true,
});
