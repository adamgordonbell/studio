/**
 * build-composition-edits.ts — the edit that makes the composition, from where the lines were found.
 *
 * In: the draft, its `LineOutcome`s and the edge inputs. Out: one `addComposition` edit, the clips it
 * was written from (build-clip.ts), and the check of what will play against what the match asked for.
 * Walks the draft (a heading opens at the next clip, an unplaced line is text, a placed one
 * raw-clips.ts), then merges (merge-clips.ts) and places edges (place-edges.ts). Changes nothing it
 * is given.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, ResolvedProject, LocateResult } from "../types.js";
import { isTextClip } from "./line-outcome.js";
import { pickVideoScene } from "../script-convert.js";
import { isQuote, type ScriptSegment } from "../script.js";
import type { Edit } from "../store/types.js";
import { writeClips, type AudioClip, type BuildClip, type DraftClips } from "./build-clip.js";
import type { EdgeInputs } from "./edge-inputs.js";
import { mergeClips } from "./merge-clips.js";
import { placeEdges } from "./place-edges.js";
import { rawClips } from "./raw-clips.js";
import { intentKey, verifyAssembly, type AssemblyIntent, type AssemblySummary } from "./assembly-verify.js";

/**
 * The draft as clips at the transcript's times, before any join. `intents`: per recording, its words
 * and which of them the clips were made to play.
 */
function draftClips(
  segments: readonly ScriptSegment[],
  outcomes: LocateResult["outcomes"],
  narratorId: string | undefined,
): { draft: DraftClips; intents: Map<string, AssemblyIntent> } {
  const clips: BuildClip[] = [];
  let headings: string[] = []; // read, and waiting for the clip they open at
  const add = (...made: BuildClip[]) => {
    if (made.length === 0) return;
    clips.push({ ...made[0], headings }, ...made.slice(1));
    headings = [];
  };

  const intents = new Map<string, AssemblyIntent>();
  /** The word lists already in `intents`: every line of a route brings the same one, the whole recording. */
  const indexed = new Set<readonly AlignmentWord<RefT>[]>();
  const intentFor = (refId: string): AssemblyIntent => {
    let it = intents.get(refId);
    if (!it) intents.set(refId, (it = { words: new Map(), intended: new Set() }));
    return it;
  };

  for (const seg of segments) {
    const outcome = outcomes.get(seg);
    if (seg.type === "heading") {
      headings.push(seg.text);
      continue;
    }
    if (outcome?.kind !== "placed") {
      if (!isTextClip(seg, outcome)) continue;
      const label = isQuote(seg) && seg.speaker ? `[${seg.speaker}] ` : "";
      add({ kind: "text", text: label + seg.text + "\n", speakerId: narratorId, lines: [seg], headings: [] });
      continue;
    }
    const { route } = outcome;
    const { clips: made, asked } = rawClips(seg, outcome);
    const intent = intentFor(route.mediaRefId);
    if (!indexed.has(route.alignment)) {
      indexed.add(route.alignment);
      for (const w of route.alignment) intent.words.set(intentKey(w), w);
    }
    for (const w of asked) intent.intended.add(intentKey(w));
    add(...made);
  }
  return { draft: { clips, trailing: headings }, intents };
}

export interface BuiltComposition {
  edit: Extract<Edit, { type: "addComposition" }>;
  /** The edit's clips, in its order, each with the draft lines it plays. */
  clips: BuildClip[];
  /** What will play against what the match asked for; none when no line has audio. */
  assembly?: AssemblySummary;
}

/** The composition of a matched draft. Its clips carry no text: applying the edit takes that from the words they play. */
export function buildComposition(
  segments: readonly ScriptSegment[],
  { outcomes }: Pick<LocateResult, "outcomes">,
  project: ResolvedProject,
  compositionName: string,
  {
    edges = {},
    scene,
  }: {
    edges?: EdgeInputs;
    /** `--scene`: the track scene whose picture every card shows (id / name / fragment). */
    scene?: string;
  } = {},
): BuiltComposition {
  // The voice of a line that stays text.
  const narratorVoice = project.voiceMap.voices.find((v) => v.name.toLowerCase() === "narrator");
  const { draft, intents } = draftClips(segments, outcomes, narratorVoice?.speakerId || narratorVoice?.id);

  // Joins first, on the transcript's times: only the cuts that are left have an edge to place. A
  // recording with no level keeps its cuts where the transcript has them.
  const merged = mergeClips(draft.clips, edges.recordings ?? new Map());
  const placed = placeEdges(merged.clips, edges);
  const { clips } = placed;

  const plays = clips.filter((c): c is AudioClip => c.kind === "audio");
  const assembly =
    intents.size > 0
      ? verifyAssembly(
          plays.map((c) => ({ mediaRefId: c.mediaRefId, t0: c.offset, t1: c.offset + c.duration })),
          intents,
          [...merged.bridged, ...placed.moved],
        )
      : undefined;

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

  const { specs, markers, cardBoundaries } = writeClips({ clips, trailing: draft.trailing });
  return {
    edit: {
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
    clips,
    assembly,
  };
}
