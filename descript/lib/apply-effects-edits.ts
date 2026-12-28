/**
 * apply-effects-edits.ts — Compute store-layer edits for adding compressor + limiter effects, and for taking every effect off the tracks.
 *
 * Bridge between apply-effects detection logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import { uuid } from "./doc-ids.js";
import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";

export interface ApplyEffectsStats {
  scenesModified: number;
  scenesSkipped: number;
  effectsAdded: number;
}

export interface ClearEffectsStats {
  /** each track that had any, with their types */
  tracks: { track: string; effects: string[] }[];
}

/** Every effect on the project's tracks taken off: the recordings have their own dynamics. */
export function computeClearEffectsEdits(project: ResolvedProject): { edits: Edit[]; stats: ClearEffectsStats } {
  const had = (project.doc.sequenceScenes ?? []).filter((s) => s.effects?.length);
  return {
    edits: had.map((s) => ({ type: "setSceneEffects", sceneId: s.id, effects: [] })),
    stats: { tracks: had.map((s) => ({ track: s.name ?? s.id, effects: (s.effects ?? []).map((e) => `${e.type.split(".").at(-1)}${e.isDisabled ? " (off)" : ""}`) })) },
  };
}

const COMPRESSOR_TYPE = "com.descript.webaudio.compressor";
const LIMITER_TYPE = "com.superpowered.limiter";

const COMPRESSOR = {
  type: COMPRESSOR_TYPE,
  keyframes: [{ offset: 0, value: [0.76, 0.02631578947368421, 0.15, 0.4, 0.25] }],
  isDisabled: false,
};

const LIMITER = {
  type: LIMITER_TYPE,
  keyframes: [{ offset: 0, value: [0.8494850021680094, 0.9247425010840047, 0.0990990990990991] }],
  isDisabled: false,
};

export function computeEffectsEdits(project: ResolvedProject): { edits: Edit[]; stats: ApplyEffectsStats } {
  const scenes = project.doc.sequenceScenes || [];
  const edits: Edit[] = [];

  let scenesModified = 0;
  let scenesSkipped = 0;
  let effectsAdded = 0;

  for (const scene of scenes) {
    const existing = scene.effects || [];
    const hasCompressor = existing.some((e) => e.type === COMPRESSOR_TYPE);
    const hasLimiter = existing.some((e) => e.type === LIMITER_TYPE);

    if (hasCompressor && hasLimiter) {
      scenesSkipped++;
      continue;
    }

    const merged = [...existing];

    if (!hasCompressor) {
      merged.push({ ...COMPRESSOR, id: uuid() });
      effectsAdded++;
    }
    if (!hasLimiter) {
      merged.push({ ...LIMITER, id: uuid() });
      effectsAdded++;
    }

    edits.push({
      type: "setSceneEffects",
      sceneId: scene.id,
      effects: merged,
    });

    scenesModified++;
  }

  return {
    edits,
    stats: { scenesModified, scenesSkipped, effectsAdded },
  };
}
