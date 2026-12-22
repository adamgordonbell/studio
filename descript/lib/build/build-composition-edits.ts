/**
 * build-composition-edits.ts — the edit that makes the composition, from where the lines were found.
 *
 * In: the draft, its `LineOutcome`s and the edge inputs. Out: one `addComposition` edit. Walks the
 * draft (a heading is a card and a marker, an unplaced line is text, a placed one raw-clips.ts),
 * then merges, places edges, and checks what will play against what the match asked for.
 */

import type { AlignmentWord, ResolvedProject, LocateResult } from "../types.js";
import { isTextClip } from "./line-outcome.js";
import { pickVideoScene } from "../script-convert.js";
import { isQuote, type ScriptSegment } from "../script.js";
import type { Edit, TauSpec, MarkerSpec, CardBoundarySpec } from "../store/types.js";
import type { SnapMeta, SpecProvenance } from "./clip-words.js";
import type { EdgeInputs } from "./edge-inputs.js";
import { mergeTaus } from "./merge-clips.js";
import { snapTaus } from "./place-edges.js";
import { rawClips } from "./raw-clips.js";
import { intentKey, verifyAssembly, type AssemblyDeviation, type AssemblyIntent } from "./assembly-verify.js";

/** The `addComposition` edit. Its clips carry no text: applying it takes that from the words they play. */
export function computeBuildCompositionEdits(
  segments: ScriptSegment[],
  located: LocateResult,
  project: ResolvedProject,
  compositionName: string,
  {
    edges = {},
    scene,
    provenance,
  }: {
    edges?: EdgeInputs;
    /** `--scene`: the track scene whose picture every card shows (id / name / fragment). */
    scene?: string;
    /** Filled (when given) with spec → the draft segments it plays. Changes nothing else. */
    provenance?: SpecProvenance;
  } = {},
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
  /** The word lists already in `intents`: every line of a route brings the same one, the whole recording. */
  const indexed = new Set<readonly AlignmentWord[]>();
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

    // Matched quote or narration → audio clips.
    const { route } = outcome;
    const { clips, asked } = rawClips(seg, outcome);
    const intent = intentFor(route.mediaRefId);
    if (!indexed.has(route.alignment)) {
      indexed.add(route.alignment);
      for (const w of route.alignment) intent.words.set(intentKey(w), w);
    }
    for (const w of asked) intent.intended.add(intentKey(w));
    for (const { spec, meta } of clips) {
      specs.push(spec);
      provenance?.set(spec, [seg]);
      if (meta) snapMeta.set(spec, meta);
    }
  }

  if (edges.snap) mergeTaus(specs, markers, cardBoundaries, edges.snap, snapMeta, deviations, provenance);

  if (edges.snap || edges.trackSnap || edges.labelAnchors) snapTaus(specs, snapMeta, edges, deviations);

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
