/**
 * apply-effects-edits.ts — Compute store-layer edits for adding compressor + limiter effects.
 *
 * Bridge between apply-effects detection logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import { uuid } from "./doc-helpers.js";
import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";

export interface ApplyEffectsStats {
  scenesModified: number;
  scenesSkipped: number;
  effectsAdded: number;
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
