/**
 * Rule: tau-text-drift (assertion; formerly lj-drift)
 *
 * For every clip whose text the app checks (lib/checked-clips.ts: in compositions, transcripts,
 * track scenes, pinned layers and restorable scenes, struck through or not), check that its
 * `text.string` pairs word-for-word with the alignment slice from
 * `mediaRef.voiceover.metadata.alignment`. The slice mirrors Descript's `d3`
 * (chunk-5007/80399.js:333) — 50% occupancy, asymmetric < vs <= at boundaries —
 * which is the same rule `lJ` uses to set `validity.isAlignmentValid` and the
 * UI uses to show drift squiggles. A deterministic mirror of Descript's own
 * pairing: if it fails to pair, the tau text has drifted — hence an assertion.
 *
 * Symptom: drift underlines on clips in Descript's UI; nudging the timeline
 * triggers Descript's `tq` auto-correction (rewrites tau text from the slice)
 * and clears the squiggle, but the underlying state stays bad until that
 * rewrite cascades through every affected tau.
 *
 * Auto-fix covers ONE case, the only lossless one: a track-scene clip whose text is BLANK
 * while its audio span holds words. Nothing was ever written there to preserve, so the fix
 * writes the words back — from the track's standalone Transcript when that still pairs (keeps
 * punctuation and case), else the raw alignment spelling — and rolls the sequence up. That is
 * the shape one episode had on 2026-10-23: crosstalk spreads split a clip whose words the resolver
 * had dropped, 44 blank track clips, 13k words gone from the combined alignment, 31 min of
 * blank comp clips. The comp clips are not fixed directly: the roll-up rewrites them.
 *
 * A second lossless case: a track-scene clip that is only MISSING words — every word of its
 * text is still in the alignment, in order (`missing`). The fix inserts the absent words in
 * raw spelling and leaves every existing token, punctuation and paragraph break as it was.
 * That is the shape a source-lane restore left before 71de05b (observed 2026-10-29: "I want"
 * lost at a seam): the grown clip kept its old text over the brought-back words.
 *
 * Every other drift stays report-only. Two paths to clear it after detection:
 *   (a) For drift caused by a stale combined sequence alignment (silenced
 *       words still in the alignment array, or words missing from it after
 *       per-track edits), apply a `rebuildSequenceAlignment` Edit — see
 *       remove-continuers-edits.ts for the canonical use.
 *   (b) Otherwise, the producer that wrote the bad text needs to be fixed
 *       at source. Save with `--force` to publish the bad state for triage.
 *
 * Descript enforces this in the UI whatever `validity.isAlignmentValid` says: a drifted
 * composition tau fails load ("[initial-invalid-document] … corrupt text/audio alignment data")
 * and every edit ("[edit-document-m2]") — seen live on a real video project, 2026-09-27. Hence
 * error severity, and a no-new check in the save gate (lib/lint/index.ts saveGateNoNewRules).
 *
 * See docs/validity-and-drift.md for the full invariant.
 */

import { plus } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import { staged } from "../inputs.js";
import type { AlignmentWord, MediaRef, ResolvedTrack, FormattedWord, TimedTau, TrackTau } from "../../types.js";
import { isAudioTau } from "../../types.js";
import type { Edit } from "../../store/types.js";
import { pairTextWithAlignment, renderFormattedWords } from "../../text/formatted-word.js";
import { sliceFormattedWords } from "../../text/resolve-formatted-words.js";
import { wordSliceIndex, wordsInSpan } from "../../word-slice.js";
import { formatTime } from "../../utils.js";
import { isActiveAudioTau } from "../../coordinate-clock.js";
import { playsNoWords, scenesBelowCompositions, textIsChecked, type CheckedScene } from "../../checked-clips.js";
import { getOrMake } from "../../maps.js";

export interface TauTextDriftPayload {
  layer: string;
  sceneId?: string;
  tauId?: string;
  mediaRefId: string;
  offset: number;
  duration: number;
  /** Blank track-scene clip over spoken words — the lossless, auto-fixable case. */
  blank?: boolean;
  /** Track-scene clip whose text is a strict subsequence of its alignment: only words missing. */
  missing?: boolean;
}

/** `sub` appears in `full` in order (not necessarily contiguous). */
function isSubsequence(sub: string[], full: string[]): boolean {
  let j = 0;
  for (const w of full) if (j < sub.length && sub[j] === w) j++;
  return j === sub.length;
}

/** The clip's text with the alignment words it is missing inserted, raw spelling, where they
 *  fall. Existing tokens keep their exact text and following whitespace (paragraph breaks
 *  included); tokens that normalize to nothing (a lone dash) ride along unconsumed. */
function insertMissingWords(text: string, slice: AlignmentWord[]): string {
  const tokens = [...text.matchAll(/(\S+)(\s*)/g)].map((m) => ({ tok: m[1], sep: m[2], norm: driftNormalize(m[1]) }));
  let out = "", j = 0;
  const flushEmpty = () => { while (j < tokens.length && !tokens[j].norm) { out += tokens[j].tok + tokens[j].sep; j++; } };
  for (const aw of slice) {
    const norm = driftNormalize(aw.word);
    if (!norm) continue;
    flushEmpty();
    if (j < tokens.length && tokens[j].norm === norm) { out += tokens[j].tok + tokens[j].sep; j++; }
    else out += aw.word + " ";
  }
  flushEmpty();
  for (; j < tokens.length; j++) out += tokens[j].tok + tokens[j].sep;   // none expected: the check proved a subsequence
  out = out.replace(/[ \t]+$/, "");
  return /\n$/.test(text) && !out.endsWith("\n") ? out + "\n" : out;
}

const driftNormalize = (word: string): string => {
  let w = word
    .replace(/’/g, "'")
    .replace(/[^\w']/g, "")
    .toLowerCase();
  while (w.startsWith("'") || w.startsWith('"')) w = w.slice(1);
  while (w.endsWith("'") || w.endsWith('"')) w = w.slice(0, -1);
  return w;
};

function tokenizeNormalized(text: string): string[] {
  const out: string[] = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const w = driftNormalize(m[0]);
    if (w) out.push(w);
  }
  return out;
}

/** Drift rows for the scenes of the given layers, in order. */
function driftRows(refById: ReadonlyMap<string, MediaRef>, scenesByLayer: { layer: string; scenes: CheckedScene[] }[]): Issue<"tau-text-drift">[] {
  const issues: Issue<"tau-text-drift">[] = [];
  const slices = new Map<string, (start: number, end: number) => AlignmentWord[]>();
  const slicesOf = (ref: MediaRef | undefined) =>
    getOrMake(slices, ref?.id ?? "", () => wordSliceIndex(ref?.voiceover?.metadata?.alignment ?? []));
  for (const { layer, scenes } of scenesByLayer) {
    for (const scene of scenes) {
      const taus = scene.timeline?.superTau?.taus ?? [];
      const sceneLabel = scene.name || scene.id?.substring(0, 8) || "?";

      for (const tau of taus) {
        const ref = refById.get(tau.audioSegment?.mediaRefId ?? "");
        if (!textIsChecked(tau, ref)) continue;
        const seg = tau.audioSegment;
        const slice = playsNoWords(tau) ? [] : slicesOf(ref)(seg.offset, plus(seg.offset, seg.duration));
        const alignWords = slice.map((aw) => driftNormalize(aw.word)).filter(Boolean);
        const tauWords = tokenizeNormalized(tau.text?.string ?? "");

        if (alignWords.length === 0 && tauWords.length === 0) continue;
        if (tauWords.length === alignWords.length && tauWords.every((w, i) => w === alignWords[i])) continue;

        const tauPreview = tauWords.slice(0, 5).join(" ") + (tauWords.length > 5 ? "…" : "");
        const alignPreview = alignWords.slice(0, 5).join(" ") + (alignWords.length > 5 ? "…" : "");
        const blank = layer === "sequenceScene" && tauWords.length === 0;
        const missing = !blank && (layer === "sequenceScene" || layer === "transcript") && tauWords.length < alignWords.length && isSubsequence(tauWords, alignWords);
        const data: TauTextDriftPayload = { layer, sceneId: scene.id, tauId: tau.id, mediaRefId: seg.mediaRefId, offset: seg.offset, duration: seg.duration, ...(blank ? { blank } : {}), ...(missing ? { missing } : {}) };
        issues.push({
          rule: "tau-text-drift",
          severity: "error",
          message: `${layer} "${sceneLabel}" tau ${tau.id?.substring(0, 8) ?? "?"} @ ${formatTime(seg.offset)}: text[${tauWords.length}] "${tauPreview}" vs align[${alignWords.length}] "${alignPreview}"${blank ? " (blank clip over words — fixable)" : missing ? ` (${alignWords.length - tauWords.length} word(s) missing — fixable)` : ""}`,
          location: `${layer}/${sceneLabel}`,
          fixable: blank || missing,
          data,
        });
      }
    }
  }
  return issues;
}

export const tauTextDriftRule = defineRule({
  name: "tau-text-drift",
  description: "Tau text doesn't pair with the raw alignment slice (50% occupancy) — Descript would show drift squiggles. Deterministic mirror of lJ.",
  class: "assertion",

  check(inp) {
    const { doc, refById } = inp;
    // The transcripts, track scenes and pinned layers read no composition: a relint after a composition edit
    // takes their rows from the last one (lint/inputs.ts staged; copied, since callers annotate rows).
    const below = staged(inp, "tau-text-drift:below-compositions", () =>
      driftRows(refById, scenesBelowCompositions(doc)),
    );
    return [...structuredClone(below), ...driftRows(refById, [{ layer: "composition", scenes: (doc.compositions ?? []) as CheckedScene[] }])];
  },

  fix(project, issues) {
    const edits: Edit[] = [];
    const touched = new Set<ResolvedTrack>();
    for (const issue of issues) {
      const p = issue.data;
      if (!p.blank && !p.missing) continue;
      if (p.layer === "transcript") {
        // A standalone Transcript short of words its own alignment has: insert them where they
        // fall. Text only, so no sequence rebuild follows.
        const tr = (project.doc.transcripts ?? []).find((t) => t.id === p.sceneId);
        const tau = tr?.timeline?.superTau?.taus?.find((t) => t.id === p.tauId);
        const align = project.mediaRefById.get(p.mediaRefId)?.voiceover?.metadata?.alignment;
        if (!tau || !align) continue;
        edits.push({ type: "setTranscriptTauText", tauId: tau.id, text: insertMissingWords(tau.text?.string ?? "", wordsInSpan(align, p.offset, p.offset + p.duration)) });
        continue;
      }
      const track = project.tracks.find((t) => t.scene.id === p.sceneId);
      const tau = track?.scene.timeline.superTau.taus.find((t) => t.id === p.tauId);
      if (!track || !tau || !isAudioTau(tau)) continue;
      const seg = tau.audioSegment;
      const text = p.blank ? blankClipText(track, tau)
        : insertMissingWords(tau.text?.string ?? "", wordsInSpan(project.mediaRefById.get(seg.mediaRefId)?.voiceover?.metadata?.alignment ?? [], seg.offset, plus(seg.offset, seg.duration)));
      if (!text) continue;
      edits.push({
        type: "replaceTau",
        tauId: tau.id,
        newTaus: [{ mediaRefId: seg.mediaRefId, offset: seg.offset, duration: seg.duration, gain: seg.gain, speed: seg.speed, suppressAutoMerge: seg.suppressAutoMerge, ...(tau.isBlocked ? { isBlocked: true } : {}), text }],
      });
      touched.add(track);
    }
    for (const seq of project.sequences) {
      if (seq.tracks.some((t) => touched.has(t))) edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
    }
    return edits;
  },
});

/** The words a blank clip's span holds, as text. The standalone Transcript is the better
 *  source (its formatting survives) when it still pairs against the whole alignment; else the
 *  resolver's words for the track, which for the blank clip are the raw spelling. Either way
 *  the clip gets exactly the slice Descript's lJ expects, so the drift clears. */
function blankClipText(track: ResolvedTrack, tau: TimedTau<TrackTau>): string | null {
  const seg = tau.audioSegment;
  let words: FormattedWord[] | null = null;
  const audioTaus = (track.transcript?.timeline?.superTau?.taus ?? []).filter(isActiveAudioTau);
  try {
    const paired: FormattedWord[] = [];
    for (const t of audioTaus) {
      const a = t.audioSegment;
      paired.push(...pairTextWithAlignment(t.text.string, wordsInSpan(track.alignment, a.offset, plus(a.offset, a.duration))));
    }
    if (paired.length === track.alignment.length) words = paired;
  } catch {
    words = null; // the Transcript drifted too — fall through to the resolver's words
  }
  // A struck clip's words are not among the track's own: they come from the recording.
  const held = wordsInSpan(track.alignment, seg.offset, plus(seg.offset, seg.duration));
  const slice = tau.isBlocked && !words
    ? pairTextWithAlignment(held.map((w) => w.word).join(" "), held)
    : sliceFormattedWords(words ?? track.formattedWords, seg.offset, seg.duration);
  if (slice.length === 0) return null;
  return renderFormattedWords(slice).replace(/\s+$/, "") + "\n";
}
