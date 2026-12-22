/**
 * comp-edits.ts — a batch of composition clip edits written down as JSON, addressed by CLIP INDEX.
 *
 * The verb behind `descript edit-comp`. An editor reviewing an export says "drop clips 21–23, start
 * clip 24 at 33:29.2, and clip 130 is two takes of the same line — merge them". This module turns
 * that list into the edit primitives FST already has (`lib/fst/edits.ts`) plus one `replaceTau` for
 * a take swap, applies them in order through `applyEdits`, and describes what changed.
 *
 * Spec (one JSON array, applied in order):
 *
 *   {"op":"trim",   "idx":24,  "edge":"start"|"end", "to":<src s>}   move one edge (in OR out)
 *   {"op":"remove", "idx":[21,22,23]}                               delete whole clips
 *   {"op":"merge",  "idx":130}                                      collapse the contiguous run headed here
 *   {"op":"cut",    "s0":<src s>, "s1":<src s>[, "ref":<seq>]}      excise a source span from whichever
 *                                                                   clip holds it (edge spans → trim/remove);
 *                                                                   "ref" = sequence name or ref id, needed
 *                                                                   when clips of two sequences hold it
 *   {"op":"set",    "idx":7, "pieces":[[s0,s1],…]}                  replace a clip with new source spans
 *                                                                   (a take swap — no bound against the
 *                                                                   neighbours' source, unlike trim)
 *   {"op":"move",   "idx":[40,41], "before":36|"end"}               reorder: lift these clips (in this
 *                                                                   order) and reinsert them before
 *                                                                   clip 36 — ids, spans, text unchanged
 *
 * `idx` is a position among the composition's audio taus (taus with an `audioSegment`, spacers
 * included) AS OF BEFORE ANY EDIT. Every index is resolved to a tau id when the plan is built, so a
 * remove does not shift the indexes that follow it in the same file. `cut` carries no index: a source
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

import { asRef } from "./clock-types.js";
import { renderedDuration } from "./coordinate-clock.js";
import type { ResolvedProject, ResolvedComposition, Tau } from "./types.js";
import type { Edit, TauSpec } from "./store/types.js";
import { applyEdits } from "./store/apply-edits.js";
import { buildFstEdits, MIN_TRIM_DUR, otherSequence, type FstEdit } from "./fst/edits.js";
import { sequenceLabel } from "./doc-helpers.js";

// ─── Spec ─────────────────────────────────────────────────────────────────────

export type CompEditSpec =
  | { op: "trim"; idx: number; edge: "start" | "end"; to: number }
  | { op: "remove"; idx: number[] }
  | { op: "merge"; idx: number }
  | { op: "cut"; s0: number; s1: number; ref?: string }
  | { op: "set"; idx: number; pieces: [number, number][] }
  | { op: "move"; idx: number[]; before: number | "end" };

export const COMP_EDIT_OPS = ["trim", "remove", "merge", "cut", "set", "move"] as const;

/** One video frame at 29.97 fps: a cut edge this close to a clip edge is the clip edge (no sliver). */
export const FRAME = 1001 / 30000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Validate a parsed edits.json. Throws naming the offending entry (`edits[3]: …`); never guesses. */
export function parseCompEditSpecs(raw: unknown): CompEditSpec[] {
  if (!Array.isArray(raw)) throw new Error("edits.json must be a JSON array of edit objects");
  return raw.map((e, i) => {
    const at = `edits[${i}]`;
    if (!isObj(e)) throw new Error(`${at}: not an object`);
    const op = e.op;
    switch (op) {
      case "trim": {
        if (!isIndex(e.idx)) throw new Error(`${at}: trim needs an integer idx ≥ 0`);
        if (e.edge !== "start" && e.edge !== "end") throw new Error(`${at}: trim edge must be "start" or "end"`);
        if (!isTime(e.to)) throw new Error(`${at}: trim needs "to" (source seconds ≥ 0)`);
        return { op, idx: e.idx, edge: e.edge, to: e.to };
      }
      case "remove": {
        const idx = Array.isArray(e.idx) ? e.idx : isIndex(e.idx) ? [e.idx] : null;
        if (!idx || idx.length === 0 || !idx.every(isIndex)) throw new Error(`${at}: remove needs idx: [int, …] (a non-empty list of clip indexes)`);
        return { op, idx: idx };
      }
      case "merge": {
        if (!isIndex(e.idx)) throw new Error(`${at}: merge needs an integer idx ≥ 0 (the head of the run)`);
        return { op, idx: e.idx };
      }
      case "cut": {
        if (!isTime(e.s0) || !isTime(e.s1)) throw new Error(`${at}: cut needs s0 and s1 (source seconds ≥ 0)`);
        if (!(e.s1 > e.s0)) throw new Error(`${at}: cut needs s1 > s0 (got ${e.s0}–${e.s1})`);
        if (e.ref !== undefined && (typeof e.ref !== "string" || !e.ref)) throw new Error(`${at}: cut ref must be a sequence name or a mediaRef id`);
        return typeof e.ref === "string" ? { op, s0: e.s0, s1: e.s1, ref: e.ref } : { op, s0: e.s0, s1: e.s1 };
      }
      case "set": {
        if (!isIndex(e.idx)) throw new Error(`${at}: set needs an integer idx ≥ 0`);
        const pieces = e.pieces;
        if (!Array.isArray(pieces) || pieces.length === 0) throw new Error(`${at}: set needs pieces: [[s0, s1], …] (at least one span)`);
        const out: [number, number][] = [];
        pieces.forEach((p, k) => {
          if (!Array.isArray(p) || p.length !== 2 || !isTime(p[0]) || !isTime(p[1])) throw new Error(`${at}: pieces[${k}] must be [s0, s1] in source seconds`);
          if (p[1] - p[0] < MIN_TRIM_DUR) throw new Error(`${at}: pieces[${k}] is ${(p[1] - p[0]).toFixed(3)}s — a piece needs at least ${MIN_TRIM_DUR}s`);
          out.push([p[0], p[1]]);
        });
        return { op, idx: e.idx, pieces: out };
      }
      case "move": {
        const idx = Array.isArray(e.idx) ? e.idx : isIndex(e.idx) ? [e.idx] : null;
        if (!idx || idx.length === 0 || !idx.every(isIndex)) throw new Error(`${at}: move needs idx: [int, …] (the clips to lift, in their new order)`);
        if (new Set(idx).size !== idx.length) throw new Error(`${at}: move lists a clip twice`);
        const before = e.before;
        if (before !== "end" && !isIndex(before)) throw new Error(`${at}: move needs "before": a clip index, or "end"`);
        if (before !== "end" && idx.includes(before)) throw new Error(`${at}: move target #${before} is one of the moved clips`);
        return { op, idx: idx, before };
      }
      default:
        throw new Error(`${at}: unknown op ${JSON.stringify(op)} (one of ${COMP_EDIT_OPS.join(", ")})`);
    }
  });
}

// ─── Plan ─────────────────────────────────────────────────────────────────────

/** The taus an `idx` counts over: every tau carrying an audioSegment (kept clips AND spacers), in
 *  composition order. Text-only script clips are skipped. */
export function audioTaus(rc: ResolvedComposition): Tau[] {
  return rc.taus.filter((t) => t.audioSegment);
}

export interface PlannedStep {
  spec: CompEditSpec;
  /** One line for the dry-run report, with the source times the index resolved to. */
  describe: string;
  /** Build the Edit[] against the CURRENT project. Index-addressed steps carry their tau ids from
   *  planning; `cut` resolves its clip here, against the state the earlier steps left. Returns the
   *  tau ids the step touched (for the neighbourhood report). */
  build: (project: ResolvedProject) => { edits: Edit[]; touched: string[] };
}

export interface CompEditPlan {
  comp: string;
  /** Audio taus before any edit — what every `idx` in the file meant. */
  before: Tau[];
  steps: PlannedStep[];
}

const fmt = (s: number): string => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
const span = (a: { offset: number; duration: number }): string => `${fmt(a.offset)}–${fmt(a.offset + a.duration)}`;

/** Resolve every index against the composition as it is now and lay out the steps. Throws on an
 *  index past the end or a set/trim/merge aimed at a spacer; nothing is applied. */
export function planCompEdits(project: ResolvedProject, compName: string, specs: CompEditSpec[]): CompEditPlan {
  const rc = findComp(project, compName);
  const before = audioTaus(rc);
  const comp = rc.composition.name ?? compName;

  const tauAt = (i: number, what: string): Tau => {
    const t = before[i];
    if (!t) throw new Error(`${what}: no clip #${i} — "${comp}" has ${before.length} audio taus (#0–#${before.length - 1})`);
    return t;
  };
  const clipAt = (i: number, what: string): Tau & { audioSegment: NonNullable<Tau["audioSegment"]> & { mediaRefId: string } } => {
    const t = tauAt(i, what);
    if (!t.audioSegment?.mediaRefId) throw new Error(`${what}: clip #${i} (${span(t.audioSegment!)}) is a spacer, not a kept audio clip`);
    return t as Tau & { audioSegment: NonNullable<Tau["audioSegment"]> & { mediaRefId: string } };
  };
  const fst = (e: FstEdit, touched: string[]) => (p: ResolvedProject) => ({ edits: buildFstEdits(p, e), touched });

  const steps: PlannedStep[] = specs.map((spec) => {
    switch (spec.op) {
      case "trim": {
        const t = clipAt(spec.idx, "trim");
        const a = t.audioSegment;
        const from = spec.edge === "start" ? a.offset : a.offset + a.duration;
        return {
          spec,
          describe: `trim    #${spec.idx} ${spec.edge} ${fmt(from)} → ${fmt(spec.to)}  (${span(a)})`,
          build: fst({ op: "trim", comp, tauId: t.id, edge: spec.edge, toSrcTime: spec.to }, [t.id]),
        };
      }
      case "remove": {
        const taus = spec.idx.map((i) => tauAt(i, "remove"));
        return {
          spec,
          describe: spec.idx.map((i, k) => `remove  #${i} ${span(taus[k].audioSegment!)}`).join("\n"),
          build: fst({ op: "remove-taus", comp, tauIds: taus.map((t) => t.id) }, taus.map((t) => t.id)),
        };
      }
      case "merge": {
        const t = clipAt(spec.idx, "merge");
        return {
          spec,
          describe: `merge   run headed by #${spec.idx} ${span(t.audioSegment)}`,
          build: fst({ op: "merge", comp, headTauId: t.id }, [t.id]),
        };
      }
      case "set": {
        const t = clipAt(spec.idx, "set");
        const a = t.audioSegment;
        const newTaus: TauSpec[] = spec.pieces.map(([p0, p1]) => ({
          mediaRefId: a.mediaRefId,
          offset: p0,
          duration: p1 - p0,
          speed: a.speed ?? 1,
          gain: a.gain ?? 1,
          suppressAutoMerge: true,
          // text omitted → applyEdits carves it for the NEW span (carveText)
        }));
        return {
          spec,
          describe: `set     #${spec.idx} ${span(a)} → ${spec.pieces.map(([p0, p1]) => `${fmt(p0)}–${fmt(p1)}`).join(" + ")}`,
          build: () => ({ edits: [{ type: "replaceTau", tauId: t.id, newTaus }], touched: [t.id] }),
        };
      }
      case "move": {
        const taus = spec.idx.map((i) => tauAt(i, "move"));
        const target = spec.before === "end" ? null : tauAt(spec.before, "move");
        const where = target ? `before #${spec.before} ${span(target.audioSegment!)}` : "to the end";
        return {
          spec,
          describe: spec.idx.map((i, k) => `move    #${i} ${span(taus[k].audioSegment!)} ${where}`).join("\n"),
          build: () => ({
            edits: [{ type: "moveTaus", tauIds: taus.map((t) => t.id), beforeTauId: target?.id ?? null }],
            touched: taus.map((t) => t.id),
          }),
        };
      }
      case "cut": {
        return {
          spec,
          describe: `cut     ${fmt(spec.s0)}–${fmt(spec.s1)} (source span; clip resolved at apply time)`,
          build: (p) => {
            const cur = audioTaus(findComp(p, comp));
            // A source span names a moment on ONE clock, but a comp that plays from two
            // sequences (e.g. interview + narration) has clips of both covering the same
            // seconds. `ref` picks the sequence; without it, a span held by clips of two
            // sequences is refused rather than cut from whichever comes first.
            const want = spec.ref ? refsFor(p, spec.ref) : null;
            const holding = cur.filter((x) => {
              const s = x.audioSegment!;
              return !!s.mediaRefId && (!want || want.has(s.mediaRefId)) && s.offset <= spec.s0 + 1e-3 && s.offset + s.duration >= spec.s1 - 1e-3;
            });
            const t = holding[0];
            if (!t) throw new Error(`cut: no kept clip in "${comp}"${spec.ref ? ` on ${spec.ref}` : ""} holds ${fmt(spec.s0)}–${fmt(spec.s1)} (a removed span, or a span across two clips?)`);
            const other = otherSequence(p);
            const rival = holding.find((x) => other(t.audioSegment!.mediaRefId!, x.audioSegment!.mediaRefId!));
            if (rival) {
              const label = (x: Tau) => sequenceNameOf(p, x.audioSegment!.mediaRefId!);
              throw new Error(
                `cut: ${fmt(spec.s0)}–${fmt(spec.s1)} is held by clips of two sequences ("${label(t)}" and "${label(rival)}") — add "ref" to say which`,
              );
            }
            const s = t.audioSegment!;
            const lo = s.offset, hi = s.offset + s.duration;
            const atStart = spec.s0 - lo < FRAME, atEnd = hi - spec.s1 < FRAME;
            const e: FstEdit =
              atStart && atEnd ? { op: "remove-taus", comp, tauIds: [t.id] }
              : atStart ? { op: "trim", comp, tauId: t.id, edge: "start", toSrcTime: spec.s1 }
              : atEnd ? { op: "trim", comp, tauId: t.id, edge: "end", toSrcTime: spec.s0 }
              : { op: "cut", comp, tauId: t.id, refId: s.mediaRefId, s0: asRef(spec.s0), s1: asRef(spec.s1) }; // spec times are on the clip's ref, checked against its offsets above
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

const total = (ts: Tau[]): number => ts.reduce((n, t) => n + renderedDuration(t.audioSegment), 0);

/** The dry-run report: the plan, the before/after totals, then every touched tau with its
 *  neighbours in the AFTER list — source span, source gap to the previous tau (a seam's jump),
 *  and the first words — so an edit's landing can be read without opening Descript. */
export function describeCompEdits(plan: CompEditPlan, result: CompEditResult): string[] {
  const after = audioTaus(findComp(result.project, plan.comp));
  const lines: string[] = [];
  for (const s of plan.steps) lines.push(...s.describe.split("\n"));
  lines.push("");
  lines.push(`taus ${plan.before.length} → ${after.length}; length ${total(plan.before).toFixed(3)} → ${total(after).toFixed(3)} s`);
  const near = (i: number) => [i - 1, i, i + 1].some((j) => after[j] && result.touched.has(after[j].id));
  let shown = false;
  after.forEach((t, i) => {
    if (!near(i)) return;
    if (!shown) {
      lines.push("after (touched taus * and their neighbours; gap = source jump from the previous tau):");
      shown = true;
    }
    const a = t.audioSegment!;
    const p = after[i - 1]?.audioSegment;
    const gap = p && p.mediaRefId === a.mediaRefId ? a.offset - (p.offset + p.duration) : null;
    const words = t.text.string.replace(/\s+/g, " ").trim();
    const head = words.length > 48 ? words.slice(0, 47) + "…" : words;
    lines.push(
      `  #${String(i).padStart(3)} ${span(a).padEnd(17)} gap ${gap == null ? "    ×" : gap.toFixed(3).padStart(8)}${a.mediaRefId ? "" : " (spacer)"}${result.touched.has(t.id) ? "  *" : "   "}  ${head}`,
    );
  });
  return lines;
}

/** Every audio tau with the index an edits.json would use: `#idx  comp m:ss.s  source span  dur  words`.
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
  let pos = 0;
  taus.forEach((t, i) => {
    const a = t.audioSegment!;
    const rendered = renderedDuration(a);
    if (!range || (i >= range[0] && i <= range[1])) {
      const words = t.text.string.replace(/\s+/g, " ").trim();
      lines.push(
        `#${String(i).padStart(3)}  ${fmt(pos).padStart(8)}  ${span(a).padEnd(17)} ${a.duration.toFixed(2).padStart(6)}s${a.mediaRefId ? "  " : " (spacer)"}${seqTag ? `  [${seqTag(a.mediaRefId)}]` : ""}  ${words.length > 70 ? words.slice(0, 69) + "…" : words}`,
      );
    }
    pos += rendered;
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

/** Exact name, else case-insensitive; an edit verb never substring-matches. Lists the names on a miss. */
export function findComp(project: ResolvedProject, name: string): ResolvedComposition {
  const rc =
    project.compositions.find((c) => c.composition.name === name) ??
    project.compositions.find((c) => (c.composition.name ?? "").toLowerCase() === name.toLowerCase());
  if (!rc) {
    const names = project.compositions.map((c) => `  ${c.composition.name ?? "?"}`).join("\n");
    throw new Error(`composition "${name}" not found. Compositions:\n${names}`);
  }
  return rc;
}
