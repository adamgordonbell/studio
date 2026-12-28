/**
 * apply-effects-edits.ts — Compute store-layer edits for adding compressor + limiter effects, and for taking every effect off the tracks.
 *
 * Bridge between apply-effects detection logic and the store Edit pattern.
 * Does NOT mutate the project — returns Edit[] for applyEdits to apply.
 */

import { uuid } from "./doc-ids.js";
import type { CompT } from "./clock-types.js";
import { compPlaces, isActiveAudioTau, SAME } from "./coordinate-clock.js";
import type { AudioSegment, ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";

export interface ApplyEffectsStats {
  scenesModified: number;
  scenesSkipped: number;
  effectsAdded: number;
}

/** A stretch of a composition that the tracks' effects did not treat as they did the talk around it. */
export interface ListenTo {
  composition: string;
  from: CompT;
  to: CompT;
  text: string;
  /** the recording it plays directly, past the tracks */
  recording?: string;
  /** its own gain, at its least and at its most: 1 is none */
  volume: [number, number];
}

export interface ClearEffectsStats {
  /** each track that had any, with their types */
  tracks: { track: string; effects: string[] }[];
  /** what can be louder or quieter than the talk around it once they are off */
  listen: ListenTo[];
}

/** What a clip's own gain and volume effects multiply it by, at the least and at the most. */
function ownVolume(a: AudioSegment): [number, number] {
  return (a.effects ?? []).filter((e) => e.type === "volume" && !e.isDisabled).reduce<[number, number]>(([lo, hi], e) => {
    const values = e.keyframes.map((k): unknown => k.value).filter((v) => typeof v === "number");
    return values.length ? [lo * Math.min(...values), hi * Math.max(...values)] : [lo, hi];
  }, [a.gain ?? 1, a.gain ?? 1]);
}

/** In each composition that plays one of `sceneIds`: the clips with a volume of their own, set to sound right
 *  with the effects on, and the ones that play a recording directly, which the effects never reached. Clips of
 *  one kind end to end are one row. A layer (pin) is not looked at. */
function setAgainst(project: ResolvedProject, sceneIds: ReadonlySet<string>): ListenTo[] {
  const refs = new Map(project.doc.mediaLibrary.mediaRefs.map((r) => [r.id, r]));
  return project.doc.compositions.flatMap(({ name, timeline }) => {
    const placed = compPlaces(timeline.superTau.taus).flatMap(({ tau, start, end }) => (isActiveAudioTau(tau) ? [{ tau, start, end, ref: refs.get(tau.audioSegment.mediaRefId) }] : []));
    if (!placed.some(({ ref }) => ref?.audio?.trackSceneIds?.some((id) => sceneIds.has(id)))) return [];
    const rows: ListenTo[] = [];
    for (const { tau, start, end, ref } of placed) {
      const volume = ownVolume(tau.audioSegment);
      const recording = ref && !ref.audio?.trackSceneIds ? (ref.displayName ?? ref.id) : undefined;
      if (volume[1] <= 0 || (recording === undefined && volume[0] === 1 && volume[1] === 1)) continue;
      const last = rows.at(-1);
      if (last && last.to >= start - SAME && last.recording === recording && last.volume[0] === volume[0] && last.volume[1] === volume[1]) {
        Object.assign(last, { to: end, text: last.text + tau.text.string });
      } else rows.push({ composition: name ?? "?", from: start, to: end, text: tau.text.string, ...(recording === undefined ? {} : { recording }), volume });
    }
    return rows.map((r) => ({ ...r, text: r.text.replace(/\s+/g, " ").trim() }));
  });
}

/** Every effect on the project's tracks taken off: the recordings have their own dynamics. */
export function computeClearEffectsEdits(project: ResolvedProject): { edits: Edit[]; stats: ClearEffectsStats } {
  const had = (project.doc.sequenceScenes ?? []).filter((s) => s.effects?.length);
  return {
    edits: had.map((s) => ({ type: "setSceneEffects", sceneId: s.id, effects: [] })),
    stats: { listen: setAgainst(project, new Set(had.filter((s) => s.effects?.some((e) => !e.isDisabled)).map((s) => s.id))), tracks: had.map((s) => ({ track: s.name ?? s.id, effects: (s.effects ?? []).map((e) => `${e.type.split(".").at(-1)}${e.isDisabled ? " (off)" : ""}`) })) },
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
