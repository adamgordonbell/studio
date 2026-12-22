/**
 * build-composition-edits.ts — Bridge between build-composition and the store Edit pattern.
 *
 * Converts the output of locateSegments into Edit[] (addComposition) for applyEdits.
 * Replicates the tau construction logic from buildTausAndCards, but produces
 * TauSpec/MarkerSpec/CardBoundarySpec instead of raw Tau/Component objects.
 */

import { passagesOf, type ResolvedProject, type LocateResult } from "../types.js";
import { isTextClip } from "./line-outcome.js";
import { pickVideoScene } from "../script-convert.js";
import { isQuote, type ScriptSegment } from "../script.js";
import { CONTINUATION } from "./draft-model.js";
import type { Edit, TauSpec, MarkerSpec, CardBoundarySpec } from "../store/types.js";
import type { SnapMeta, SpecProvenance } from "./clip-words.js";
import type { EnergyLookup, LabelAnchors, LabelNoise, RefineLoudCuts, TrackEnergy } from "./edge-inputs.js";
import { mergeTaus } from "./merge-clips.js";
import { snapTaus } from "./place-edges.js";
import { intentKey, verifyAssembly, type AssemblyDeviation, type AssemblyIntent } from "./assembly-verify.js";

/**
 * Convert located draft segments into store-layer Edit[].
 *
 * Produces a single addComposition edit with TauSpecs, markers, and card boundaries
 * that replicate what buildTausAndCards + buildCompositionFromSegments produced.
 *
 * Audio taus omit text — applyEdits derives it from formatted words (text layer),
 * keeping the build/text boundary clean.
 */
export function computeBuildCompositionEdits(
  segments: ScriptSegment[],
  located: LocateResult,
  project: ResolvedProject,
  compositionName: string,
  snap?: EnergyLookup,
  trackSnap?: TrackEnergy,
  labelAnchors?: LabelAnchors,
  refine?: RefineLoudCuts,
  /** `--scene`: the track scene whose picture every card shows (id / name / fragment). */
  scene?: string,
  /** Filled (when given) with spec → the draft segments it plays. Changes nothing else. */
  provenance?: SpecProvenance,
  /** The labeling's noise tiles per speaker (stage F reads them as sound). */
  labelNoise?: LabelNoise,
): Edit[] {
  const { outcomes } = located;

  // Boundaries are energy-snapped: each edge moves to the nearest sustained
  // silence trough (bounded by neighbouring words), then a post-pass bridges
  // short source-adjacent gaps so the joins play contiguous. This is the only
  // build strategy. When a matched ref has no source energy (the caller couldn't
  // resolve local WAVs or pull the audio from Descript), that ref degrades per
  // run to an alignment-only contiguous join — silence carried by word timings
  // rather than by the waveform.

  // Find a "Narrator" voice for script clip taus (defaultSpeaker)
  const narratorVoice = project.voiceMap.voices.find((v) => v.name.toLowerCase() === "narrator");
  const narratorSpeakerId = narratorVoice?.speakerId || narratorVoice?.id;

  const specs: TauSpec[] = [];
  const markers: MarkerSpec[] = [];
  const cardBoundaries: CardBoundarySpec[] = [];
  // Raw specs are built first; mergeTaus bridges source-adjacent gaps; snapTaus
  // then snaps only the surviving real-cut edges on the kept speaker's track.
  const snapMeta = new Map<TauSpec, SnapMeta>();

  // Post-assembly verify inputs: per-ref word universe + the exact word set the
  // raw specs were built to play, plus every deviation the passes record.
  const deviations: AssemblyDeviation[] = [];
  const intents = new Map<string, AssemblyIntent>();
  const intentFor = (refId: string): AssemblyIntent => {
    let it = intents.get(refId);
    if (!it) intents.set(refId, (it = { words: new Map(), intended: new Set() }));
    return it;
  };

  for (const seg of segments) {
    const outcome = outcomes.get(seg);

    if (seg.type === "heading") {
      const markerText = seg.text;
      // Card and marker will anchor to the next tau (current specs.length)
      cardBoundaries.push({ tauIndex: specs.length });
      markers.push({ text: markerText, tauIndex: specs.length });
      continue;
    }

    if (outcome?.kind !== "placed") {
      if (isTextClip(seg, outcome)) {
        // Text-only tau — no audioSegment
        const label = isQuote(seg) && seg.speaker ? `[${seg.speaker}] ` : "";
        specs.push({
          text: label + seg.text + "\n",
          isScriptClip: false,
          defaultSpeakerId: narratorSpeakerId,
        });
        provenance?.set(specs[specs.length - 1], [seg]);
      }
      continue;
    }

    // Matched quote or narration → audio tau.
    // Text is omitted — applyEdits derives it from formatted words so it
    // matches the underlying alignment exactly (no draft/alignment drift).
    const { match, route } = outcome;
    const alignWords = route.alignment;
    const mediaRefId = route.mediaRefId;
    const startTime = match.startTime;
    const endTime = match.endTime;

    // A match can place one draft segment across disjoint source spans —
    // match.startTime/endTime only covers the first passage, so filtering by
    // that range silently dropped the rest.
    const passages = passagesOf(match);

    // Words inside any passage of this match
    const wordsInRange = alignWords.filter((w) =>
      passages.some((p) => w.startTime >= p.startTime - 0.001 && w.endTime <= p.endTime + 0.001),
    );
    const passageOf = (w: { startTime: number; endTime: number }): number =>
      passages.findIndex((p) => w.startTime >= p.startTime - 0.001 && w.endTime <= p.endTime + 0.001);

    if (mediaRefId) {
      const intent = intentFor(mediaRefId);
      for (const w of alignWords) intent.words.set(intentKey(w), w);
      for (const w of wordsInRange) intent.intended.add(intentKey(w));
    }

    if (wordsInRange.length === 0) {
      // Fallback: no alignment words inside the match (rare). Emit a single
      // spec with PRE_ROLL on the raw match start.
      const PRE_ROLL = 0.12;
      const offset = Math.max(0, startTime - PRE_ROLL);
      const spec: TauSpec = { mediaRefId, offset, duration: endTime - offset, suppressAutoMerge: true };
      if (seg.continuesAsParagraph) spec.continuesAsParagraph = true;
      specs.push(spec);
      provenance?.set(spec, [seg]);
      if (mediaRefId) {
        // Whatever the raw fallback span covers IS the intent for this segment.
        const intent = intentFor(mediaRefId);
        for (const w of alignWords) {
          if (w.startTime >= offset && w.startTime < endTime) intent.intended.add(intentKey(w));
        }
      }
      continue;
    }

    // Split a matched segment into multiple taus only when it would exceed
    // MAX_TAU_LEN (default 3 min) — a conservative safety cap, not active
    // splitting. Probing showed Descript doesn't flag taus by length up to 10
    // min, and real conversational quotes top out ~31 s, so this never fires on
    // normal content; it just guards against a pathologically long quote. We
    // split at the *longest* internal silence (the most natural pause), which
    // the snap logic then renders as a lossless seam.
    // Legacy gap-based splitting stays available via SPLIT_GAP env (default off).
    const MAX_TAU_LEN = process.env.MAX_TAU_LEN ? parseFloat(process.env.MAX_TAU_LEN) : 180;
    const SPLIT_GAP = process.env.SPLIT_GAP ? parseFloat(process.env.SPLIT_GAP) : Infinity;
    const PRE_ROLL = 0.12;

    type Run = { firstIdx: number; lastIdx: number };
    // Recursively split [a,b] at its largest internal gap until each piece's
    // source span is within MAX_TAU_LEN.
    const splitByLength = (a: number, b: number, out: Run[]): void => {
      const span = wordsInRange[b].endTime - wordsInRange[a].startTime;
      if (b <= a || span <= MAX_TAU_LEN) {
        out.push({ firstIdx: a, lastIdx: b });
        return;
      }
      let bestIdx = a + 1;
      let bestGap = -Infinity;
      for (let i = a + 1; i <= b; i++) {
        const gap = wordsInRange[i].startTime - wordsInRange[i - 1].endTime;
        if (gap > bestGap) {
          bestGap = gap;
          bestIdx = i;
        }
      }
      splitByLength(a, bestIdx - 1, out);
      splitByLength(bestIdx, b, out);
    };

    const runs: Run[] = [];
    // First apply legacy gap-based splitting (off by default), then enforce the
    // length cap on each resulting run.
    const initial: Run[] = [];
    let runStart = 0;
    for (let i = 1; i < wordsInRange.length; i++) {
      const gap = wordsInRange[i].startTime - wordsInRange[i - 1].endTime;
      // A passage boundary always splits — bridging it would play the source
      // audio between the passages, which the match deliberately skipped.
      if (gap > SPLIT_GAP || passageOf(wordsInRange[i]) !== passageOf(wordsInRange[i - 1])) {
        initial.push({ firstIdx: runStart, lastIdx: i - 1 });
        runStart = i;
      }
    }
    initial.push({ firstIdx: runStart, lastIdx: wordsInRange.length - 1 });
    for (const r of initial) splitByLength(r.firstIdx, r.lastIdx, runs);

    // Ellipsis-split pieces (see splitOnEllipsis): pieces 2..N carry a
    // leading "... " marker that must reach tau text so the dump round-trip
    // preserves the split. Pieces 1..N-1 carry continuesAsParagraph so
    // adjacent same-speaker taus render as one paragraph in Descript UI.
    const isContinuationPiece = isQuote(seg) && seg.text.startsWith(CONTINUATION);
    const continuesAsParagraph = !!seg.continuesAsParagraph;

    // RAW run edges only — alignment word times plus small margins. Continuity
    // is decided by the MERGE pass below from these raw gaps; energy snapping is
    // deferred to a post-merge pass that touches ONLY the surviving real-cut
    // edges (see end of function). Snapping here would perturb the merge's
    // continuity test and could push a contiguous pair into source overlap.
    const rawStart = (run: Run): number => {
      const first = wordsInRange[run.firstIdx];
      const overallIdx = alignWords.indexOf(first);
      const prevWord = overallIdx > 0 ? alignWords[overallIdx - 1] : null;
      const gapBefore = prevWord ? first.startTime - prevWord.endTime : first.startTime;
      return first.startTime - Math.min(PRE_ROLL, gapBefore);
    };
    const runStarts = runs.map(rawStart);

    runs.forEach((run, runIdx) => {
      const first = wordsInRange[run.firstIdx];
      const last = wordsInRange[run.lastIdx];
      const isLastRun = runIdx === runs.length - 1;
      const offset = runStarts[runIdx];

      const lastOverall = alignWords.indexOf(last);
      const nextSrcWord = lastOverall >= 0 && lastOverall + 1 < alignWords.length ? alignWords[lastOverall + 1] : null;
      // Internal split → end at the next run's raw start (lossless; the merge
      // re-collapses it, or a real pause turns it into a real cut). Final run —
      // or a run ending its passage (extending to the next run's start would
      // play the skipped between-passage audio) → extend to just shy of the
      // next source word; the post-merge snap pass refines real-cut edges.
      const nextRunSamePassage = !isLastRun && passageOf(wordsInRange[runs[runIdx + 1].firstIdx]) === passageOf(last);
      let end: number;
      if (!isLastRun && nextRunSamePassage) {
        end = runStarts[runIdx + 1];
      } else {
        const gapAfter = nextSrcWord ? nextSrcWord.startTime - last.endTime : 0;
        end = nextSrcWord ? nextSrcWord.startTime - Math.min(PRE_ROLL, gapAfter) : last.endTime;
      }

      const spec: TauSpec = { mediaRefId, offset, duration: end - offset, suppressAutoMerge: true };
      // First run of a continuation piece carries the "... " marker.
      if (runIdx === 0 && isContinuationPiece) spec.prependText = CONTINUATION;
      // A tau "continues" (no paragraph break after it) when the draft segment
      // continues, OR this is an intermediate run of a length-split segment.
      if (continuesAsParagraph || !isLastRun) spec.continuesAsParagraph = true;
      specs.push(spec);
      provenance?.set(spec, [seg]);
      const firstOverall = alignWords.indexOf(first);
      const prevSrcWord = firstOverall > 0 ? alignWords[firstOverall - 1] : null;
      snapMeta.set(spec, {
        startSpeaker: first.speaker?.speakerId,
        startWordOnset: first.startTime,
        prevWordEnd: prevSrcWord ? prevSrcWord.endTime : null,
        endSpeaker: last.speaker?.speakerId,
        endWordStart: last.startTime,
        endWordOffset: last.endTime,
        nextWordStart: nextSrcWord ? nextSrcWord.startTime : null,
      });
    });
  }

  if (snap) mergeTaus(specs, markers, cardBoundaries, snap, snapMeta, deviations, provenance);

  if (snap || trackSnap || labelAnchors) snapTaus(specs, snap, trackSnap, snapMeta, labelAnchors, deviations, refine, labelNoise);

  // Post-assembly verify: diff final tau coverage against the matched-span
  // intent; every word-level deviation is labeled by the pass that recorded it
  // (bridge = intentional, echo/trim = defect). Stashed on stats for the CLI.
  if (intents.size > 0) {
    const finalSpans = specs
      .filter((s) => s.mediaRefId && s.offset != null && s.duration != null)
      .map((s) => ({ mediaRefId: s.mediaRefId!, t0: s.offset!, t1: s.offset! + s.duration! }));
    located.stats.assembly = verifyAssembly(finalSpans, intents, deviations);
  }

  // Detect video metadata from source tracks — the shared camera pick (set-video/apply-edits
  // use the same resolver), overridable per build with --scene.
  const videoSeq = pickVideoScene(project.doc, scene);
  const videoMetadata = videoSeq?.videoMetadata
    ? {
        width: videoSeq.videoMetadata.width,
        height: videoSeq.videoMetadata.height,
        framerateNumerator: videoSeq.videoMetadata.framerateNumerator,
        framerateDenominator: videoSeq.videoMetadata.framerateDenominator,
      }
    : undefined;

  const edits: Edit[] = [
    {
      type: "addComposition",
      name: compositionName,
      specs,
      registerInFolder: true,
      addCardBoundary: true, // ensure card at start if no heading provides one
      markers,
      cardBoundaries,
      videoMetadata,
      sequenceSceneId: videoSeq?.id, // every card shows this scene's picture
    },
  ];

  return edits;
}
