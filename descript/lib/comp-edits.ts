/**
 * comp-edits.ts — a batch of composition clip edits written down as JSON, addressed by clip id.
 *
 * The verb behind `descript edit-comp`. An editor reviewing an export says "drop these three clips,
 * start the next at 33:29.2, and this one is two takes of the same line — merge them". This module turns
 * that list into the edit primitives FST already has (`lib/fst/edits.ts`) plus one `replaceTau` for
 * a take swap, applies them in order through `applyEdits`, and describes what changed.
 *
 * Spec (one JSON array, applied in order):
 *
 *   {"op":"trim",   "clip":"838b7c13", "edge":"start"|"end", "to":<src time>}   move one edge (in OR out)
 *   {"op":"remove", "clip":["838b7c13","1c3626e0"]}                 delete whole clips
 *   {"op":"merge",  "clip":"838b7c13"}                              collapse the contiguous run headed here
 *   {"op":"cut",    "s0":<src time>, "s1":<src time>[, "ref":<seq>]}  excise a source span from whichever
 *                                                                   clip holds it (edge spans → trim/remove);
 *                                                                   "ref" = sequence name or ref id, needed
 *                                                                   when clips of two sequences hold it
 *   {"op":"set",    "clip":"838b7c13", "pieces":[[s0,s1],…]}        replace a clip with new source spans
 *                                                                   (a take swap — no bound against the
 *                                                                   neighbours' source, unlike trim)
 *   {"op":"move",   "clip":["838b7c13"], "before":"1c3626e0"|"end"} reorder: lift these clips (in this
 *                                                                   order) and reinsert them before
 *                                                                   that one — ids, spans, text unchanged
 *   {"op":"pause",  "at":<comp time>, "seconds":0.35}              silence where two clips meet: a gap that
 *                                                                   plays nothing and moves what follows
 *                                                                   later by as much (lib/comp-pause.ts).
 *                                                                   "before" or "after": a clip's id, in
 *                                                                   place of "at"
 *
 *   {"op":"mute",   "spans":[["Ann",12.4,12.9],…]}                  silence one speaker's track, times on that track's own
 *                                                                   clock (a filler row's span). Nothing moves
 *   {"op":"shorten","spans":[["838b7c13",s0,s1],…]}                 take these stretches out of the clips named, all
 *                                                                   together: pauses. One row in History
 *
 * A clip is named as every listing prints it (lib/clip-name.ts); a time is seconds or `m:ss.ss`, as
 * printed. `idx` is the older spelling of `clip`. A number is a position among the composition's audio
 * taus (spacers included) AS OF BEFORE ANY EDIT, and is read only when the caller says so (`byIndex`,
 * `edit-comp --by-index`): other listings count otherwise. Every clip is resolved to its id when the
 * plan is built. `cut` names no clip: a source
 * span is stable across the earlier edits in the batch, so it resolves to the clip holding it at
 * apply time.
 *
 * Text is never written here. Every piece omits `text`, so `applyEdits` carves it from the source
 * alignment for the piece's own span — the rule that keeps an extended or swapped clip pairing with
 * its words (`carveText`; the 2026-09-25 drift that bricked three projects came from carving the
 * OLD span). The save gate (`lintForSave` with the loaded doc as baseline) is the check that this
 * held; `edit-comp` runs it in memory before deciding whether to save.
 *
 * Pure: no I/O, no transport. Loading, the gate report and saving live in `cli/edit-comp.ts`.
 */

import { type CompT, type PlayDur, type RecDur, type RefT, type TrackT } from "./clock-types.js";
import { holdsSpan, compPlaces, compLength, isActiveAudioTau } from "./coordinate-clock.js";
import { pieceOf } from "./clip-piece.js";
import type { ResolvedProject, ResolvedComposition, Tau, AudioTau, TimedTau } from "./types.js";
import { isAudioTau, isTimedTau } from "./types.js";
import type { Edit, TauSpec } from "./store/types.js";
import { applyEdits } from "./store/apply-edits.js";
import { buildCompCutBatchEdits, buildFstEdits, buildTrackRedactBatchEdits, heardPart, MIN_TRIM_DUR, otherSequence, type FstEdit } from "./fst/edits.js";
import { sequenceLabel } from "./doc-helpers.js";
import { formatTimeHundredths, readTime } from "./utils.js";
import { found } from "./address.js";
import { clipName, clipNamed, type ClipRef } from "./clip-name.js";
import { requireComposition } from "./pick-comp.js";
import { joinAt, joinBeside, PAUSE_MAX_S, PAUSE_MIN_S, pauseEdits } from "./comp-pause.js";
import { describePause, heardAround } from "./comp-pause-heard.js";
import type { RowsOf } from "./fst/resolved.js";
import { asTrackName, trackByName } from "./id-types.js";
import type { TrackEnergy } from "./audio/resolve-energy.js";

// ─── Spec ─────────────────────────────────────────────────────────────────────

export type CompEditSpec =
  | { op: "trim"; clip: ClipRef; edge: "start" | "end"; to: RefT }
  | { op: "remove"; clip: ClipRef[] }
  | { op: "merge"; clip: ClipRef }
  | { op: "cut"; s0: RefT; s1: RefT; ref?: string }
  | { op: "set"; clip: ClipRef; pieces: [RefT, RefT][] }
  | { op: "move"; clip: ClipRef[]; before: ClipRef }
  | ({ op: "pause"; seconds: PlayDur } & PausePlace)
  | { op: "mute"; spans: [speaker: string, s0: TrackT, s1: TrackT][] }
  | { op: "shorten"; spans: [clip: ClipRef, s0: RefT, s1: RefT][] };
/** Where a pause goes: a composition time as of before any edit, or a clip and its side. */
type PausePlace = { at: CompT } | { clip: ClipRef; side: "before" | "after" };

export const COMP_EDIT_OPS = ["trim", "remove", "merge", "cut", "set", "move", "pause", "mute", "shorten"] as const;

/** One video frame at 29.97 fps: a cut edge this close to a clip edge is the clip edge (no sliver). */
export const FRAME: RecDur = 1001 / 30000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isClip = (v: unknown): v is ClipRef => (typeof v === "number" ? Number.isInteger(v) && v >= 0 : typeof v === "string" && v.trim() !== "");
/** A time as the file gives it: seconds, or `m:ss.ss`. Null when it is neither. A moment of a clip's own
 *  source, but for a pause's place. */
const timeOf = <T extends CompT | RefT | TrackT = RefT>(v: unknown): T | null => {
  const t = typeof v === "string" ? readTime(v) : typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  return t as T | null;
};

/** `[[name, s0, s1], …]`. */
function spansOf<T extends RefT | TrackT>(raw: unknown, what: string, name: string): [ClipRef, T, T][] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${what} needs spans: [["<${name}>", s0, s1], …]`);
  return raw.map((x: unknown, k) => {
    const [who, a, b] = Array.isArray(x) && x.length === 3 ? (x as unknown[]) : [], s0 = timeOf<T>(a), s1 = timeOf<T>(b);
    if (!isClip(who) || s0 === null || s1 === null || !(s1 > s0)) throw new Error(`${what}: spans[${k}] must be ["<${name}>", s0, s1], with s1 > s0`);
    return [who, s0, s1];
  });
}

/** Validate a parsed edits.json. Throws naming the offending entry (`edits[3]: …`); never guesses. */
export function parseCompEditSpecs(raw: unknown): CompEditSpec[] {
  if (!Array.isArray(raw)) throw new Error("edits.json must be a JSON array of edit objects");
  return raw.map((e: unknown, i) => {
    const at = `edits[${i}]`;
    if (!isObj(e)) throw new Error(`${at}: not an object`);
    const { op } = e;
    if (e.clip !== undefined && e.idx !== undefined) throw new Error(`${at}: "clip" and "idx" are one field: give "clip"`);
    const named = e.clip ?? e.idx;
    const one = (what = ""): ClipRef => {
      if (!isClip(named)) throw new Error(`${at}: ${String(op)} needs "clip": a clip's id${what}`);
      return named;
    };
    const several = (what: string): ClipRef[] => {
      const all: unknown[] = Array.isArray(named) ? named : [named];
      if (all.length === 0 || !all.every(isClip)) throw new Error(`${at}: ${String(op)} needs "clip": a clip's id, or a non-empty list of them${what}`);
      return all;
    };
    switch (op) {
      case "trim": {
        const clip = one();
        if (e.edge !== "start" && e.edge !== "end") throw new Error(`${at}: trim edge must be "start" or "end"`);
        const to = timeOf(e.to);
        if (to === null) throw new Error(`${at}: trim needs "to" (a source time: seconds or m:ss.ss)`);
        return { op, clip, edge: e.edge, to };
      }
      case "remove":
        return { op, clip: several("") };
      case "merge":
        return { op, clip: one(" (the head of the run)") };
      case "cut": {
        const s0 = timeOf(e.s0), s1 = timeOf(e.s1);
        if (s0 === null || s1 === null) throw new Error(`${at}: cut needs s0 and s1 (source times: seconds or m:ss.ss)`);
        if (!(s1 > s0)) throw new Error(`${at}: cut needs s1 > s0 (got ${s0}–${s1})`);
        if (e.ref !== undefined && (typeof e.ref !== "string" || !e.ref)) throw new Error(`${at}: cut ref must be a sequence name or a mediaRef id`);
        return typeof e.ref === "string" ? { op, s0, s1, ref: e.ref } : { op, s0, s1 };
      }
      case "set": {
        const clip = one();
        const { pieces } = e;
        if (!Array.isArray(pieces) || pieces.length === 0) throw new Error(`${at}: set needs pieces: [[s0, s1], …] (at least one span)`);
        return {
          op, clip,
          pieces: pieces.map((p: unknown, k): [RefT, RefT] => {
            const [s0, s1] = Array.isArray(p) && p.length === 2 ? [timeOf(p[0]), timeOf(p[1])] : [null, null];
            if (s0 === null || s1 === null) throw new Error(`${at}: pieces[${k}] must be [s0, s1], source times (seconds or m:ss.ss)`);
            if (s1 - s0 < MIN_TRIM_DUR) throw new Error(`${at}: pieces[${k}] is ${(s1 - s0).toFixed(3)}s — a piece needs at least ${MIN_TRIM_DUR}s`);
            return [s0, s1];
          }),
        };
      }
      case "move": {
        const clip = several(" (the clips to lift, in their new order)");
        if (!isClip(e.before)) throw new Error(`${at}: move needs "before": a clip's id, or "end"`);
        return { op, clip, before: e.before };
      }
      case "pause": {
        const { seconds } = e;
        if (typeof seconds !== "number" || !(seconds >= PAUSE_MIN_S && seconds <= PAUSE_MAX_S)) throw new Error(`${at}: pause needs "seconds", from ${PAUSE_MIN_S} to ${PAUSE_MAX_S} (got ${JSON.stringify(seconds)})`);
        const given = (["at", "before", "after"] as const).filter((k) => e[k] !== undefined);
        if (given.length !== 1) throw new Error(`${at}: pause needs one of "at" (a composition time), "before" or "after" (a clip's id)${given.length ? `, not ${given.join(" and ")}` : ""}`);
        const [side] = given;
        if (side !== "at") {
          const clip = e[side];
          if (!isClip(clip)) throw new Error(`${at}: pause "${side}" must be a clip's id`);
          return { op, seconds, clip, side };
        }
        const t = timeOf<CompT>(e.at);
        if (t === null) throw new Error(`${at}: pause "at" must be a composition time (seconds or m:ss.ss)`);
        return { op, seconds, at: t };
      }
      case "mute":
        return { op, spans: spansOf<TrackT>(e.spans, `${at}: mute`, "speaker").map(([who, s0, s1]) => [String(who), s0, s1]) };
      case "shorten":
        return { op, spans: spansOf<RefT>(e.spans, `${at}: shorten`, "clip") };
      default:
        throw new Error(`${at}: unknown op ${JSON.stringify(op)} (one of ${COMP_EDIT_OPS.join(", ")})`);
    }
  });
}

/** An edit as edits.json has it, for the editor's server, which reads the list for itself. */
export function asWritten(e: CompEditSpec): object {
  if (e.op !== "pause" || "at" in e) return e;
  const { clip, side, ...rest } = e;
  return { ...rest, [side]: clip };
}

// ─── Plan ─────────────────────────────────────────────────────────────────────

/** The taus a clip's place counts over: every tau carrying an audioSegment (kept clips AND spacers), in
 *  composition order. Text-only script clips are skipped. */
export function audioTaus(rc: ResolvedComposition): TimedTau[] {
  return rc.taus.filter(isTimedTau);
}

export interface PlannedStep {
  spec: CompEditSpec;
  /** One line for the dry-run report, with the source times the clip resolved to. */
  describe: string;
  /** Build the Edit[] against the CURRENT project. Steps that name a clip carry its id from
   *  planning; `cut` resolves its clip here, against the state the earlier steps left. Returns the
   *  tau ids the step touched (for the neighbourhood report). */
  build: (project: ResolvedProject) => { edits: Edit[]; touched: string[] };
  /** how History keeps it, when it is several stretches: a row for each, or one for all */
  rowsAs?: RowsOf;
}

export interface CompEditPlan {
  comp: string;
  /** Audio taus before any edit — what the file's clips were found in. */
  before: Tau[];
  steps: PlannedStep[];
}

const span = (a: { offset: number; duration: number }): string => `${formatTimeHundredths(a.offset)}–${formatTimeHundredths(a.offset + a.duration)}`;

/** Resolve every clip against the composition as it is now and lay out the steps. Throws on one that
 *  is not there or a set/trim/merge aimed at a spacer; nothing is applied. `byIndex`: a number in the
 *  file is a clip's place, from 0 (lib/clip-name.ts). `energy`: how loud each track is, for the report of
 *  a pause; without it that says the quiet was not measured. */
export function planCompEdits(project: ResolvedProject, compName: string, specs: CompEditSpec[], { byIndex = false, energy = [] }: { byIndex?: boolean; energy?: readonly TrackEnergy[] } = {}): CompEditPlan {
  const rc = findComp(project, compName);
  const before = audioTaus(rc);
  const comp = rc.composition.name ?? compName;

  const heard = before.filter(isActiveAudioTau);
  const tauAt = (ref: ClipRef, what: string): TimedTau => before[found(`${what} in "${comp}"`, clipNamed(ref, before, { byIndex, heard })).index];
  /** a clip as the report names it: its place now, its id, its span */
  const said = (t: TimedTau): string => `#${before.indexOf(t)} ${clipName(t.id)} ${span(t.audioSegment)}`;
  const clipAt = (ref: ClipRef, what: string): AudioTau => {
    const t = tauAt(ref, what);
    if (!isAudioTau(t)) throw new Error(`${what}: clip ${said(t)} is a spacer, not a kept audio clip`);
    return t;
  };
  const fst = (e: FstEdit, touched: string[]) => (p: ResolvedProject) => ({ edits: buildFstEdits(p, e), touched });

  const paused = new Set<string>();
  const steps: PlannedStep[] = specs.map((spec) => {
    switch (spec.op) {
      case "trim": {
        const t = clipAt(spec.clip, "trim");
        const a = t.audioSegment;
        const from = spec.edge === "start" ? a.offset : a.offset + a.duration;
        return {
          spec,
          describe: `trim    ${said(t)}: ${spec.edge} ${formatTimeHundredths(from)} → ${formatTimeHundredths(spec.to)}`,
          build: fst({ op: "trim", comp, tauId: t.id, edge: spec.edge, toSrcTime: spec.to }, [t.id]),
        };
      }
      case "remove": {
        const taus = spec.clip.map((c) => tauAt(c, "remove"));
        return {
          spec,
          describe: taus.map((t) => `remove  ${said(t)}`).join("\n"),
          build: fst({ op: "remove-taus", comp, tauIds: taus.map((t) => t.id) }, taus.map((t) => t.id)),
        };
      }
      case "merge": {
        const t = clipAt(spec.clip, "merge");
        return {
          spec,
          describe: `merge   run headed by ${said(t)}`,
          build: fst({ op: "merge", comp, headTauId: t.id }, [t.id]),
        };
      }
      case "set": {
        const t = clipAt(spec.clip, "set");
        const a = t.audioSegment;
        const newTaus: TauSpec[] = spec.pieces.map(([p0, p1]) => pieceOf(a, p0, p1 - p0, t));
        return {
          spec,
          describe: `set     ${said(t)} → ${spec.pieces.map(([p0, p1]) => `${formatTimeHundredths(p0)}–${formatTimeHundredths(p1)}`).join(" + ")}`,
          build: () => ({ edits: [{ type: "replaceTau", tauId: t.id, newTaus, trim: true }], touched: [t.id] }),
        };
      }
      case "move": {
        const taus = spec.clip.map((c) => tauAt(c, "move"));
        const target = spec.before === "end" ? null : tauAt(spec.before, "move");
        if (new Set(taus).size !== taus.length) throw new Error("move lists a clip twice");
        if (target && taus.includes(target)) throw new Error(`move target ${said(target)} is one of the moved clips`);
        const where = target ? `before ${said(target)}` : "to the end";
        return {
          spec,
          describe: taus.map((t) => `move    ${said(t)} ${where}`).join("\n"),
          build: () => ({
            edits: [{ type: "moveTaus", tauIds: taus.map((t) => t.id), beforeTauId: target?.id ?? null }],
            touched: taus.map((t) => t.id),
          }),
        };
      }
      case "pause": {
        const join = "at" in spec ? joinAt(project, rc, spec.at) : joinBeside(project, rc, tauAt(spec.clip, "pause"), spec.side);
        const next = join.after.tau.id;
        if (paused.has(next)) throw new Error(`pause: two of the edits put one at ${formatTimeHundredths(join.at)}: give its whole length once`);
        paused.add(next);
        return {
          spec,
          describe: describePause(join, spec.seconds, heardAround(project, rc, join, energy)).join("\n"),
          build: (p) => ({ edits: pauseEdits(findComp(p, comp), join, spec.seconds), touched: [join.before.tau.id, next] }),
        };
      }
      case "mute":
        return {
          spec, rowsAs: "each",
          describe: `mute    ${spec.spans.length} stretch(es): ${spec.spans.map(([who, s0, s1]) => `${who} ${formatTimeHundredths(s0)}–${formatTimeHundredths(s1)}`).join(", ")}`,
          build: (p) => {
            const { edits, skipped } = buildTrackRedactBatchEdits(p, spec.spans.map(([who, s0, s1]) => heardPart(p, { track: trackByName(asTrackName(who)), s0, s1 })));
            if (skipped.length > 0) throw new Error(`mute: ${skipped[0].reason}`);
            return { edits, touched: [] };
          },
        };
      case "shorten": {
        const spans = spec.spans.map(([clip, s0, s1]) => ({ tau: clipAt(clip, "shorten"), s0, s1 }));
        return {
          spec, rowsAs: "one",
          describe: `shorten ${spans.length} stretch(es) out, ${spans.reduce((s, x) => s + x.s1 - x.s0, 0).toFixed(2)} s: ${spans.map((x) => `${clipName(x.tau.id)} ${formatTimeHundredths(x.s0)}–${formatTimeHundredths(x.s1)}`).join(", ")}`,
          build: (p) => {
            const whole = new Set(spans.filter(({ tau: { audioSegment: a }, s0, s1 }) => s0 <= a.offset + 1e-6 && s1 >= a.offset + a.duration - 1e-6).map((x) => x.tau.id));
            const { edits, skipped } = buildCompCutBatchEdits(p, comp, spans.filter((x) => !whole.has(x.tau.id)).map((x) => ({ tauId: x.tau.id, s0: x.s0, s1: x.s1 })));
            if (skipped.length > 0) throw new Error(`shorten: ${skipped[0].reason}`);
            return { edits: [...edits, ...(whole.size > 0 ? buildFstEdits(p, { op: "remove-taus", comp, tauIds: [...whole] }) : [])], touched: spans.map((x) => x.tau.id) };
          },
        };
      }
      case "cut": {
        return {
          spec,
          describe: `cut     ${formatTimeHundredths(spec.s0)}–${formatTimeHundredths(spec.s1)} (source span; clip resolved at apply time)`,
          build: (p) => {
            const cur = audioTaus(findComp(p, comp));
            // A source span names a moment on ONE clock, but a comp that plays from two
            // sequences (e.g. interview + narration) has clips of both covering the same
            // seconds. `ref` picks the sequence; without it, a span held by clips of two
            // sequences is refused rather than cut from whichever comes first.
            const want = spec.ref ? refsFor(p, spec.ref) : null;
            const holding = cur.filter(isAudioTau).filter(({ audioSegment: s }) => holdsSpan(s, spec.s0, spec.s1, 1e-3) && (!want || want.has(s.mediaRefId)));
            const t = holding[0];
            if (!t) throw new Error(`cut: no kept clip in "${comp}"${spec.ref ? ` on ${spec.ref}` : ""} holds ${formatTimeHundredths(spec.s0)}–${formatTimeHundredths(spec.s1)} (a removed span, or a span across two clips?)`);
            const other = otherSequence(p);
            const rival = holding.find((x) => other(t.audioSegment.mediaRefId, x.audioSegment.mediaRefId));
            if (rival) {
              const label = (x: AudioTau) => sequenceNameOf(p, x.audioSegment.mediaRefId);
              throw new Error(
                `cut: ${formatTimeHundredths(spec.s0)}–${formatTimeHundredths(spec.s1)} is held by clips of two sequences ("${label(t)}" and "${label(rival)}") — add "ref" to say which`,
              );
            }
            const s = t.audioSegment;
            const lo = s.offset, hi = s.offset + s.duration;
            const atStart = spec.s0 - lo < FRAME, atEnd = hi - spec.s1 < FRAME;
            const e: FstEdit =
              atStart && atEnd ? { op: "remove-taus", comp, tauIds: [t.id] }
              : atStart ? { op: "trim", comp, tauId: t.id, edge: "start", toSrcTime: spec.s1 }
              : atEnd ? { op: "trim", comp, tauId: t.id, edge: "end", toSrcTime: spec.s0 }
              : { op: "cut", comp, tauId: t.id, refId: s.mediaRefId, s0: spec.s0, s1: spec.s1 }; // spec times are on the clip's ref, checked against its offsets above
            return { edits: buildFstEdits(p, e), touched: [t.id] };
          },
        };
      }
    }
  });

  return { comp, before, steps };
}

// ─── Apply ────────────────────────────────────────────────────────────────────

export interface AppliedStep {
  step: PlannedStep;
  /** The project the step's edits were built against (History rows are derived from this pair). */
  pre: ResolvedProject;
  edits: Edit[];
}

export interface CompEditResult {
  project: ResolvedProject;
  applied: AppliedStep[];
  /** Every tau id a step named — a `set`/`cut` piece 0 keeps its id, so these still resolve after. */
  touched: Set<string>;
}

/** Run the plan in order. Each step's edits are built against the project the previous step
 *  produced and applied through `applyEdits` (`share` as the store was loaded). Pure. */
export function applyCompEditPlan(project: ResolvedProject, plan: CompEditPlan, opts?: { share?: boolean }): CompEditResult {
  const applied: AppliedStep[] = [];
  const touched = new Set<string>();
  let cur = project;
  for (const step of plan.steps) {
    const { edits, touched: ids } = step.build(cur);
    for (const id of ids) touched.add(id);
    const pre = cur;
    cur = applyEdits(cur, edits, opts);
    applied.push({ step, pre, edits });
  }
  return { project: cur, applied, touched };
}

// ─── Report ───────────────────────────────────────────────────────────────────

/** The dry-run report: the plan, the before/after totals, then every touched tau with its
 *  neighbours in the AFTER list — source span, source gap to the previous tau (a seam's jump),
 *  and the first words — so an edit's landing can be read without opening Descript. */
export function describeCompEdits(plan: CompEditPlan, result: CompEditResult): string[] {
  const after = audioTaus(findComp(result.project, plan.comp));
  const lines: string[] = [];
  for (const s of plan.steps) lines.push(...s.describe.split("\n"));
  lines.push("");
  lines.push(`taus ${plan.before.length} → ${after.length}; length ${compLength(plan.before).toFixed(3)} → ${compLength(after).toFixed(3)} s`);
  const near = (i: number) => [i - 1, i, i + 1].some((j) => after[j] && result.touched.has(after[j].id));
  let shown = false;
  after.forEach((t, i) => {
    if (!near(i)) return;
    if (!shown) {
      lines.push("after (touched taus * and their neighbours; gap = source jump from the previous tau):");
      shown = true;
    }
    const a = t.audioSegment;
    const p = after[i - 1]?.audioSegment;
    const gap = p && p.mediaRefId === a.mediaRefId ? a.offset - (p.offset + p.duration) : null;
    const words = t.text.string.replace(/\s+/g, " ").trim();
    const head = words.length > 48 ? words.slice(0, 47) + "…" : words;
    lines.push(
      `  #${String(i).padStart(3)} ${clipName(t.id)} ${span(a).padEnd(17)} gap ${gap == null ? "    ×" : gap.toFixed(3).padStart(8)}${a.mediaRefId ? "" : " (spacer)"}${result.touched.has(t.id) ? "  *" : "   "}  ${head}`,
    );
  });
  return lines;
}

/** Every audio tau with the id an edits.json would use: `#place  id  comp m:ss.s  source span  dur  words`.
 *  Comp time accumulates duration ÷ speed (the output clock); the source span is what `to`/`s0`/`s1`
 *  and `pieces` are written in. `range` narrows to [a, b] inclusive. */
export function listCompTaus(
  rc: ResolvedComposition,
  range?: [number, number],
  /** Tags each clip with its sequence (`sequenceTagger`) — only for a comp that plays from
   *  more than one, so a single-sequence listing is unchanged. */
  seqTag?: (ref: string | undefined) => string,
): string[] {
  const taus = audioTaus(rc);
  const lines: string[] = [];
  compPlaces(taus).forEach(({ tau: t, start: pos }, i) => {
    const a = t.audioSegment;
    if (!range || (i >= range[0] && i <= range[1])) {
      const words = t.text.string.replace(/\s+/g, " ").trim();
      lines.push(
        `#${String(i).padStart(3)}  ${clipName(t.id).padEnd(8)}  ${formatTimeHundredths(pos).padStart(8)}  ${span(a).padEnd(17)} ${a.duration.toFixed(2).padStart(6)}s${a.mediaRefId ? "  " : " (spacer)"}${seqTag ? `  [${seqTag(a.mediaRefId)}]` : ""}  ${words.length > 70 ? words.slice(0, 69) + "…" : words}`,
      );
    }
  });
  return lines;
}

// ─── Expect ───────────────────────────────────────────────────────────────────

export interface TauMismatch {
  index: number;
  want: { offset: number; duration: number };
  got?: { offset: number; duration: number };
}

/** Compare the after-state audio taus with an expected list ({taus:[{offset,duration}]} — the
 *  shape `cut_from_comp.py`'s comp.json carries). Positional, 2 ms tolerance. */
export function compareCompTaus(
  got: Tau[],
  want: { offset: number; duration: number }[],
  tol = 2e-3,
): { extra: number; mismatches: TauMismatch[] } {
  const mismatches: TauMismatch[] = [];
  want.forEach((w, i) => {
    const g = got[i]?.audioSegment;
    if (!g || Math.abs(w.offset - g.offset) > tol || Math.abs(w.duration - g.duration) > tol) {
      mismatches.push({ index: i, want: { offset: w.offset, duration: w.duration }, got: g ? { offset: g.offset, duration: g.duration } : undefined });
    }
  });
  return { extra: Math.max(0, got.length - want.length), mismatches };
}

// ─── helpers ──────────────────────────────────────────────────────────────────

/** The user-facing name of the sequence a ref plays from (its combined ref or one of its tracks),
 *  else the ref's 8-char prefix. */
export function sequenceNameOf(project: ResolvedProject, ref: string): string {
  const sq = project.sequences.find((s) => s.mediaRef.id === ref || s.tracks.some((t) => t.mediaRef.id === ref));
  return (sq && sequenceLabel(sq)) || ref.slice(0, 8);
}

/** A per-clip sequence tag for `listCompTaus`, or undefined when the comp's clips all come from
 *  one sequence (so the listing stays as it was). */
export function sequenceTagger(project: ResolvedProject, rc: ResolvedComposition): ((ref: string | undefined) => string) | undefined {
  const other = otherSequence(project);
  const refs = [...new Set(audioTaus(rc).map((t) => t.audioSegment?.mediaRefId).filter((r): r is string => !!r))];
  if (!refs.some((a) => refs.some((b) => other(a, b)))) return undefined;
  return (ref) => (ref ? sequenceNameOf(project, ref) : "");
}

/** A cut's `ref`: a sequence by name (case-insensitive) → its combined ref and track refs; else a
 *  mediaRef id or a ≥6-char prefix of one. Throws on no match or an ambiguous prefix. */
function refsFor(project: ResolvedProject, ref: string): Set<string> {
  const byName = project.sequences.filter((s) => sequenceLabel(s).toLowerCase() === ref.toLowerCase());
  if (byName.length === 1) return new Set([byName[0].mediaRef.id, ...byName[0].tracks.map((t) => t.mediaRef.id)]);
  const ids = [...project.mediaRefById.keys()];
  if (ids.includes(ref)) return new Set([ref]);
  const hits = ref.length >= 6 ? ids.filter((id) => id.startsWith(ref)) : [];
  if (hits.length === 1) return new Set(hits);
  const names = project.sequences.map((s) => `"${sequenceLabel(s)}"`).join(", ");
  throw new Error(`cut: ref "${ref}" names no sequence (${names}) and ${hits.length > 1 ? "is an ambiguous id prefix" : "no mediaRef id"}`);
}

/** The project's composition `name` means (lib/pick-comp.ts); a miss throws, listing the names. */
export const findComp = (project: ResolvedProject, name: string): ResolvedComposition => requireComposition(project.compositions, name);
