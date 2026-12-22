/**
 * patch-word-edits.ts — patch one misspoken word IN THE PROJECT: mute its span in the composition
 * (the picture keeps playing) and lay a donor take of the word on its own audio layer at that
 * moment. The verb behind `descript patch-word`.
 *
 * Why here and not on the export: the pipeline rule (docs/design-principles.md → the layers) puts
 * every edit in Descript. One video's single-word fix used to live in
 * a patch script re-run against every fresh export; this is the same
 * fix expressed as project state, so the export simply carries it.
 *
 * How the Descript app represents the two halves, and what this mirrors:
 *
 *   MUTE — the word's piece of the clip at `gain: 0`, audioSegment and text intact. NOT
 *   `isBlocked`: that is the app's "Ignore" (strikethrough), which drops the clip's time from
 *   playback and export — live-tested 2026-09-27 on a project clone: a blocked word shortened the
 *   audio export by exactly its length (8:18.6 vs 8:19.4) and the donor then overlapped the next
 *   words. A gain-0 piece keeps its time and picture and plays silence (the same shape as the app's
 *   silence spacers). So the target clip is split with one `replaceTau` into
 *   [before] [word, gain 0] [after] — every piece omits `text`, so `applyEdits` carves each piece's
 *   words from the source alignment for its own span (the rule that keeps the save gate's
 *   tau-text-drift check clean; comp-edits.ts has the history).
 *
 *   DONOR — an `addAudioPin` edit (lib/store/apply-edits.ts): a `PinScene` holding one audio-only
 *   clip (`channels: "audio"`) of the donor span, and a `sceneComponent` on the composition's `pins`
 *   track anchored to the muted tau at location 0. The scene/component shapes are the app-made ones
 *   from two app-made projects (see lib/types.ts PinComponent, PinScene).
 *
 * Coordinates: `at` is COMPOSITION time (the output clock, what `edit-comp --list` prints in its comp
 * column); the target word is the alignment word under that time in the clip's source. `donor` is
 * in SOURCE seconds of the donor ref (audioSegment.offset space — the span column of `--list`),
 * which defaults to the target clip's own ref (same recording, another take) and can be another
 * track's ref by name or id.
 *
 * Pure: no I/O, no transport. Loading, the gate report and saving live in `cli/patch-word.ts`.
 */

import type { ResolvedProject, ResolvedComposition, Tau, FormattedWord, MediaRef } from "./types.js";
import type { Edit, TauSpec } from "./store/types.js";
import { applyEdits } from "./store/apply-edits.js";
import { renderedDuration } from "./coordinate-clock.js";
import { sliceFormattedWords } from "./text/resolve-formatted-words.js";
import { compClipWordsOrStandIn } from "./comp-words.js";
import type { CompWord } from "./text-layer.js";
import { normalizeWord } from "./text/formatted-word.js";
import { audioTaus, findComp, FRAME } from "./comp-edits.js";
import { formatTimeHundredths } from "./utils.js";

// ─── Spec ─────────────────────────────────────────────────────────────────────

export interface PatchWordSpec {
  comp: string;
  /** Composition time (seconds) of the misspoken word. */
  at: number;
  /** The word expected at `at`; resolves an off-by-a-word `at` within the same clip. */
  word?: string;
  /** Donor span, source seconds of `donorRef`'s clock: [s0, s1]. */
  donor: [number, number];
  /** Track scene name, or mediaRef id (or ≥ 8-char prefix); default = the target clip's ref. */
  donorRef?: string;
  /** Muted span, source seconds of the target clip: [s0, s1]. Default = the word's alignment span.
   *  For a span picked by ear (the hand patch's `--patch a-b=c-d`), which often starts a little
   *  before the aligner's word and runs into the gap after it. Must contain the word, inside the clip. */
  mute?: [number, number];
  gain?: number;
  /** Fade in/out on the donor clip, seconds. Default 0.012 — the hand patch's 12 ms crossfade. */
  fade?: number;
  /** Layer name in the app; default "patch: <word>". */
  name?: string;
}

export const DEFAULT_FADE = 0.012;

/** A word's start is snapped to the clip edge when this close to it (no sliver piece). */
const EDGE_SNAP = FRAME;
/** `at` may fall this far outside the nearest word and still pick it. */
const NEAR_WORD = 0.35;

/** "1:17.2" | "77.2" → seconds. */
export function parseTime(s: string): number {
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(s.trim());
  if (!m) throw new Error(`time wants m:ss.s or seconds, got "${s}"`);
  return (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2]);
}

/** "373.79-374.58" | "6:13.79-6:14.58" → [s0, s1] (s1 > s0). */
export function parseSpan(s: string): [number, number] {
  const parts = s.trim().split("-");
  if (parts.length !== 2) throw new Error(`span wants s0-s1 (source seconds or m:ss.s), got "${s}"`);
  const a = parseTime(parts[0]), b = parseTime(parts[1]);
  if (!(b > a)) throw new Error(`span needs s1 > s0, got ${a}–${b}`);
  return [a, b];
}

// ─── Plan ─────────────────────────────────────────────────────────────────────

export interface PatchWordTarget {
  tau: Tau;
  /** Index among the composition's audio taus (what `edit-comp --list` prints). */
  index: number;
  /** Composition-clock start of the clip. */
  compStart: number;
  /** Source time under `at`. */
  src: number;
  word: FormattedWord;
  /** The muted span, source seconds, after edge snapping. */
  s0: number;
  s1: number;
  /** Composition time the muted span starts (where the donor lands). */
  compAt: number;
}

export interface PatchWordDonor {
  ref: MediaRef;
  label: string;
  s0: number;
  s1: number;
  words: FormattedWord[];
}

export interface PatchWordPlan {
  comp: string;
  compositionId: string;
  target: PatchWordTarget;
  /** The replaceTau pieces; `mutedIndex` is the muted one. */
  pieces: TauSpec[];
  mutedIndex: number;
  donor: PatchWordDonor;
  gain: number;
  fade: number;
  name: string;
  warnings: string[];
}

const span = (a: number, b: number): string => `${formatTimeHundredths(a)}–${formatTimeHundredths(b)}`;
const norm = (w: string): string => normalizeWord(w);
const preview = (ws: FormattedWord[]): string => ws.map((w) => w.formatted).join(" ").replace(/\s+/g, " ").trim();

/** Words of one composition clip in its ref's clock: the tau's own re-paired words (composition
 *  formatting), else the plain alignment slice for its span. */
function clipWords(project: ResolvedProject, tau: Tau): CompWord[] {
  return compClipWordsOrStandIn(tau, project.sequenceWordsById.get(tau.audioSegment!.mediaRefId!) ?? []);
}

/** The donor ref: default the target's; else a track scene by name, or a mediaRef by id/prefix. */
function resolveDonorRef(project: ResolvedProject, sel: string | undefined, fallback: string): { ref: MediaRef; label: string } {
  const byId = (id: string) => project.mediaRefById.get(id);
  if (!sel) {
    const ref = byId(fallback);
    if (!ref) throw new Error(`target clip's mediaRef ${fallback} is not in the media library`);
    return { ref, label: refLabel(project, ref) };
  }
  const track = project.tracks.find((t) => (t.scene.name ?? "") === sel);
  if (track) return { ref: track.mediaRef, label: `track "${sel}"` };
  const exact = byId(sel);
  if (exact) return { ref: exact, label: refLabel(project, exact) };
  if (sel.length >= 8) {
    const hits = [...project.mediaRefById.values()].filter((r) => r.id.startsWith(sel));
    if (hits.length === 1) return { ref: hits[0], label: refLabel(project, hits[0]) };
    if (hits.length > 1) throw new Error(`--donor-ref "${sel}" matches ${hits.length} media refs`);
  }
  const names = project.tracks.map((t) => `  ${t.scene.name ?? "?"}  (${t.mediaRef.id})`).join("\n");
  throw new Error(`--donor-ref "${sel}": no track of that name and no media ref with that id. Tracks:\n${names}`);
}

function refLabel(project: ResolvedProject, ref: MediaRef): string {
  const seq = project.sequences.find((s) => s.mediaRef.id === ref.id);
  if (seq) return `sequence "${seq.transcript.name ?? ref.displayName ?? ref.id.slice(0, 8)}"`;
  const track = project.tracks.find((t) => t.mediaRef.id === ref.id);
  if (track) return `track "${track.scene.name ?? ref.id.slice(0, 8)}"`;
  return `media "${ref.displayName ?? ref.name ?? ref.id.slice(0, 8)}"`;
}

/** Resolve `at` (+ `word`) to one alignment word of one kept clip, and the donor to a ref + span.
 *  Throws on anything ambiguous; nothing is applied. */
export function planPatchWord(project: ResolvedProject, spec: PatchWordSpec): PatchWordPlan {
  const rc: ResolvedComposition = findComp(project, spec.comp);
  const comp = rc.composition.name ?? spec.comp;
  const taus = audioTaus(rc);
  const warnings: string[] = [];

  // The clip under `at`, on the composition clock.
  let pos = 0;
  let hit: { tau: Tau; index: number; compStart: number } | undefined;
  for (let i = 0; i < taus.length; i++) {
    const a = taus[i].audioSegment!;
    const rendered = renderedDuration(a);
    if (spec.at >= pos && spec.at < pos + rendered) {
      hit = { tau: taus[i], index: i, compStart: pos };
      break;
    }
    pos += rendered;
  }
  if (!hit) throw new Error(`--at ${formatTimeHundredths(spec.at)} is past the end of "${comp}" (${formatTimeHundredths(pos)})`);
  const { tau, index, compStart } = hit;
  const a = tau.audioSegment!;
  if (!a.mediaRefId) throw new Error(`--at ${formatTimeHundredths(spec.at)} falls in a silence spacer (#${index}), not a kept clip`);
  if (tau.isBlocked) throw new Error(`clip #${index} under ${formatTimeHundredths(spec.at)} is ignored (struck through) — nothing plays there to patch`);
  if ((a.gain ?? 1) === 0) throw new Error(`clip #${index} under ${formatTimeHundredths(spec.at)} is already muted — patch applied once already?`);
  const speed = a.speed || 1;
  const src = a.offset + (spec.at - compStart) * speed;
  const clipEnd = a.offset + a.duration;

  // The word under `src`, or the one `word` names in this clip.
  const words = clipWords(project, tau);
  if (words.length === 0) throw new Error(`clip #${index} (${span(a.offset, clipEnd)}) has no alignment words to locate "${spec.word ?? "the word"}" in`);
  let word = words.find((w) => w.startTime <= src && src < w.endTime);
  if (!word) {
    const near = words
      .map((w) => ({ w, d: src < w.startTime ? w.startTime - src : src - w.endTime }))
      .sort((x, y) => x.d - y.d)[0];
    if (near && near.d <= NEAR_WORD) word = near.w;
  }
  if (spec.word) {
    const want = norm(spec.word);
    if (!word || norm(word.bare) !== want) {
      const matches = words.filter((w) => norm(w.bare) === want).sort((x, y) => Math.abs(x.startTime - src) - Math.abs(y.startTime - src));
      if (matches.length === 0) {
        const around = words.filter((w) => Math.abs(w.startTime - src) < 3);
        throw new Error(
          `no "${spec.word}" in clip #${index} near ${formatTimeHundredths(spec.at)} — the words there are: ${preview(around.length ? around : words.slice(0, 12))}` +
            (word ? ` (under --at: "${word.bare}")` : ""),
        );
      }
      if (matches.length > 1 && Math.abs(matches[1].startTime - src) - Math.abs(matches[0].startTime - src) < 1) {
        throw new Error(`"${spec.word}" occurs ${matches.length}× in clip #${index} near ${formatTimeHundredths(spec.at)} (${matches.map((m) => formatTimeHundredths(m.startTime)).join(", ")}) — give --at closer to the one you mean`);
      }
      const delta = matches[0].startTime - src;
      warnings.push(`--at ${formatTimeHundredths(spec.at)} was ${word ? `on "${word.bare}"` : "between words"}; took "${matches[0].bare}" ${Math.abs(delta).toFixed(2)} s ${delta > 0 ? "later" : "earlier"}`);
      word = matches[0];
    }
  }
  if (!word) throw new Error(`no word under ${formatTimeHundredths(spec.at)} in clip #${index} (source ${formatTimeHundredths(src)}); the nearest are: ${preview(words.filter((w) => Math.abs(w.startTime - src) < 3))}`);

  // The muted span: the word, clamped to the clip, snapped to an edge it nearly touches.
  let s0 = Math.max(a.offset, word.startTime);
  let s1 = Math.min(clipEnd, word.endTime);
  if (spec.mute) {
    const [m0, m1] = spec.mute;
    if (!(m0 < m1)) throw new Error(`--mute ${span(m0, m1)} is empty`);
    if (m0 < a.offset - 1e-6 || m1 > clipEnd + 1e-6) throw new Error(`--mute ${span(m0, m1)} runs outside clip #${index} (${span(a.offset, clipEnd)})`);
    if (m0 > word.startTime + 1e-6 || m1 < word.endTime - 1e-6) throw new Error(`--mute ${span(m0, m1)} doesn't cover "${word.bare}" (${span(word.startTime, word.endTime)})`);
    [s0, s1] = [Math.max(a.offset, m0), Math.min(clipEnd, m1)];
  }
  if (s0 - a.offset < EDGE_SNAP) s0 = a.offset;
  if (clipEnd - s1 < EDGE_SNAP) s1 = clipEnd;
  if (!(s1 - s0 >= EDGE_SNAP)) throw new Error(`"${word.bare}" spans only ${(s1 - s0).toFixed(3)} s inside clip #${index} — too short to mute`);

  if ((a.effects ?? []).length > 0) warnings.push(`clip #${index} carries ${a.effects!.length} effect(s); the split pieces do not (effect ids can't be shared)`);
  const piece = (o: number, d: number, muted = false): TauSpec => ({
    mediaRefId: a.mediaRefId,
    offset: o,
    duration: d,
    speed,
    gain: muted ? 0 : (a.gain ?? 1),
    suppressAutoMerge: true,
    // text omitted → applyEdits carves each piece's words for its own span
  });
  const pieces: TauSpec[] = [];
  if (s0 > a.offset) pieces.push(piece(a.offset, s0 - a.offset));
  const mutedIndex = pieces.length;
  pieces.push(piece(s0, s1 - s0, true));
  if (s1 < clipEnd) pieces.push(piece(s1, clipEnd - s1));

  // The donor.
  const { ref, label } = resolveDonorRef(project, spec.donorRef, a.mediaRefId);
  const [d0, d1] = spec.donor;
  if (ref.audio && d1 > ref.audio.duration + 1e-3) throw new Error(`--donor ${span(d0, d1)} runs past ${label} (${formatTimeHundredths(ref.audio.duration)} long)`);
  const donorWords = sliceFormattedWords(project.sequenceWordsById.get(ref.id) ?? [], d0, d1 - d0);
  if (donorWords.length === 0) warnings.push(`donor ${span(d0, d1)} covers no transcribed word in ${label}`);
  else if (!donorWords.some((w) => norm(w.bare) === norm(word.bare))) warnings.push(`donor says "${preview(donorWords)}", not "${word.bare}" — is the span right?`);
  const donorLen = d1 - d0, muteLen = (s1 - s0) / speed;
  if (Math.abs(donorLen - muteLen) > 0.25) warnings.push(`donor is ${donorLen.toFixed(2)} s, the muted word ${muteLen.toFixed(2)} s — the layer ${donorLen > muteLen ? "runs past the mute" : "leaves a gap"}`);

  return {
    comp,
    compositionId: rc.composition.id,
    target: { tau, index, compStart, src, word, s0, s1, compAt: compStart + (s0 - a.offset) / speed },
    pieces,
    mutedIndex,
    donor: { ref, label, s0: d0, s1: d1, words: donorWords },
    gain: spec.gain ?? 1,
    fade: spec.fade ?? DEFAULT_FADE,
    name: spec.name ?? `patch: ${word.bare}`,
    warnings,
  };
}

// ─── Apply ────────────────────────────────────────────────────────────────────

export interface PatchWordResult {
  project: ResolvedProject;
  /** Step 1 (the split) — its edits and the project they were built against. */
  split: { pre: ResolvedProject; edits: Edit[] };
  /** Step 2 (the layer) — likewise; anchored to the muted piece step 1 produced. */
  pin: { pre: ResolvedProject; edits: Edit[] };
  /** The muted tau after both steps. */
  muted: Tau;
}

/** Two `applyEdits` passes: the split first, then the pin anchored to the muted piece the split
 *  minted (piece ids are deterministic, so the anchor — and every pin id seeded off it — is the
 *  same on every run). Pure. */
export function applyPatchWordPlan(project: ResolvedProject, plan: PatchWordPlan, opts?: { share?: boolean }): PatchWordResult {
  const splitEdits: Edit[] = [{ type: "replaceTau", tauId: plan.target.tau.id, newTaus: plan.pieces }];
  const mid = applyEdits(project, splitEdits, opts);

  const muted = findMutedPiece(mid, plan);
  const pinEdits: Edit[] = [
    {
      type: "addAudioPin",
      compositionId: plan.compositionId,
      anchorTauId: muted.id,
      mediaRefId: plan.donor.ref.id,
      offset: plan.donor.s0,
      duration: plan.donor.s1 - plan.donor.s0,
      name: plan.name,
      gain: plan.gain,
      fade: plan.fade,
    },
  ];
  const after = applyEdits(mid, pinEdits, opts);
  return { project: after, split: { pre: project, edits: splitEdits }, pin: { pre: mid, edits: pinEdits }, muted: findMutedPiece(after, plan) };
}

function findMutedPiece(project: ResolvedProject, plan: PatchWordPlan): Tau {
  const rc = findComp(project, plan.comp);
  const eps = 1e-6;
  const t = rc.taus.find((x) => {
    const a = x.audioSegment;
    return !!a && a.gain === 0 && a.mediaRefId === plan.target.tau.audioSegment!.mediaRefId && Math.abs(a.offset - plan.target.s0) < eps && Math.abs(a.offset + a.duration - plan.target.s1) < eps;
  });
  if (!t) throw new Error(`patch-word: the muted piece ${span(plan.target.s0, plan.target.s1)} is not in "${plan.comp}" after the split`);
  return t;
}

// ─── Report ───────────────────────────────────────────────────────────────────

/** The dry-run report: target, split, donor, layer, then the touched clips in the AFTER list. */
export function describePatchWord(plan: PatchWordPlan, result?: PatchWordResult): string[] {
  const { target: t, donor: d } = plan;
  const a = t.tau.audioSegment!;
  const lines: string[] = [];
  lines.push(`target  clip #${t.index} ${span(a.offset, a.offset + a.duration)}  word "${t.word.bare}" ${span(t.word.startTime, t.word.endTime)}  (comp ${formatTimeHundredths(plan.target.compAt)})`);
  lines.push(
    `mute    ${plan.pieces
      .map((p, i) => `[${span(p.offset!, p.offset! + p.duration!)}${i === plan.mutedIndex ? " MUTED" : ""}]`)
      .join(" ")}  — the picture keeps playing`,
  );
  lines.push(`donor   ${d.label} ${span(d.s0, d.s1)} (${(d.s1 - d.s0).toFixed(2)} s)  "${preview(d.words) || "—"}"  gain ${plan.gain.toFixed(2)}  fade ${Math.round(plan.fade * 1000)} ms`);
  lines.push(`layer   audio-only pin "${plan.name}" anchored to the muted clip @ comp ${formatTimeHundredths(plan.target.compAt)} (doc.pinScenes +1, "${plan.comp}" pins +1)`);
  for (const w of plan.warnings) lines.push(`warn    ${w}`);
  if (result) {
    const after = audioTaus(findComp(result.project, plan.comp));
    const before = audioTaus(findComp(result.split.pre, plan.comp));
    const total = (ts: Tau[]) => ts.reduce((n, x) => n + renderedDuration(x.audioSegment), 0);
    lines.push("");
    lines.push(`taus ${before.length} → ${after.length}; length ${total(before).toFixed(3)} → ${total(after).toFixed(3)} s`);
    const mi = after.findIndex((x) => x.id === result.muted.id);
    lines.push("after (the split pieces * and their neighbours):");
    for (let i = Math.max(0, mi - 2); i <= Math.min(after.length - 1, mi + 2); i++) {
      const x = after[i];
      const s = x.audioSegment!;
      const words = x.text.string.replace(/\s+/g, " ").trim();
      const star = i >= mi - plan.mutedIndex && i <= mi - plan.mutedIndex + plan.pieces.length - 1 ? "*" : " ";
      lines.push(`  #${String(i).padStart(3)} ${span(s.offset, s.offset + s.duration).padEnd(17)}${x.audioSegment?.gain === 0 && x.audioSegment.mediaRefId ? " MUTED" : x.isBlocked ? " IGNRD" : "      "} ${star}  ${words.length > 60 ? words.slice(0, 59) + "…" : words}`);
    }
    const pins = findComp(result.project, plan.comp).composition.timeline.pins?.components ?? [];
    lines.push(`pins on "${plan.comp}": ${pins.length}; pin scenes in document: ${(result.project.doc.pinScenes ?? []).length}`);
  }
  return lines;
}
