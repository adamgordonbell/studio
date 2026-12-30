/**
 * music-mix.ts — the music under a composition as tracks of a mix: what `export-wav` lays under the speech.
 *
 *   in      a document and one of its compositions
 *   out     a MixTimeline of the music alone, on the composition's clock; or a refusal
 *   owns    what a pinned layer sounds like in the mix: its trim, gain, fades and volume line
 *   not     the speech (mixdown.ts), which layers are music (fst/music-view.ts), playing any of it (audio/mixdown-render.ts)
 *
 * The app makes a track of each pinned scene and plays it by the rules of any other clip: a volume effect is a curve
 * on the recording's clock, the fades are straight lines, and an edge with no fade gets 5 ms.
 */
import { compLength } from "./coordinate-clock.js";
import { musicLayers, pinsOf, type MusicLayer } from "./fst/music-view.js";
import { DEFAULT_FADE, unsupported, type Keyframe, type MixClip, type MixTimeline } from "./mixdown.js";
import type { DescriptDocument, PinScene, ResolvedComposition } from "./types.js";

/** Is anything heard of a layer that is not music: a clip of speech, or a video's sound? A picture or a title is silent. */
function sounds(doc: DescriptDocument, scene: PinScene): boolean {
  if (scene.isMuted) return false;
  return scene.timeline.superTau.taus.some((t) => {
    const a = t.audioSegment;
    return !t.isBlocked && a?.mediaRefId !== undefined && (a.gain ?? 1) > 0 && doc.mediaLibrary.mediaRefs.find((r) => r.id === a.mediaRefId)?.audio !== undefined;
  });
}

function clipOf(l: MusicLayer, assetGuid: string): MixClip {
  const from = l.offset, to = l.offset + l.duration, up = Math.min(l.fadeIn || DEFAULT_FADE, l.duration / 2), down = Math.min(l.fadeOut || DEFAULT_FADE, l.duration / 2);
  const fades: Keyframe[] = [{ offset: from, value: 0 }, { offset: from + up, value: 1 }, { offset: to - down, value: 1 }, { offset: to, value: 0 }];
  return {
    id: l.id, mediaRefId: l.ref, assetGuid, offset: l.start, mediaOffset: from, duration: l.duration, speed: 1, gain: l.gain, keyframes: fades,
    ...(l.line.length ? { curves: [l.line.map(({ offset, value }) => ({ offset, value }))] } : {}),
  };
}

export function buildMusicTimeline(doc: DescriptDocument, rc: ResolvedComposition): MixTimeline {
  const layers = musicLayers(doc, rc), known = new Set(layers.map((l) => l.id)), scenes = new Map((doc.pinScenes ?? []).map((s) => [s.id, s]));
  for (const { sceneId } of pinsOf(rc.composition)) {
    const scene = scenes.get(sceneId);
    if (scene && !known.has(sceneId) && sounds(doc, scene)) unsupported(`the pinned layer "${scene.name ?? sceneId}", which is not music and has sound`);
  }
  for (const l of layers) {
    const scene = scenes.get(l.id), effects = [...(scene?.effects ?? []), ...(scene?.timeline.superTau.effects ?? []), ...(scene?.timeline.superTau.taus.flatMap((t) => t.audioSegment?.effects ?? []) ?? [])];
    if (l.speed !== 1) unsupported(`the music "${l.name}" at speed ${l.speed}`);
    if (effects.some((e) => !e.isDisabled && e.type !== "volume")) unsupported(`effects on the music "${l.name}"`);
  }
  const tracks = layers.filter((l) => l.gain > 0 && !rc.composition.isMuted).map((l) => {
    const guid = doc.mediaLibrary.mediaRefs.find((r) => r.id === l.ref)?.assetGuid;
    if (!guid) throw new Error(`the music "${l.file}" has no uploaded recording`);
    return { label: l.name, gain: 1, clips: [clipOf(l, guid)] };
  });
  return { compId: rc.composition.id, compName: rc.composition.name ?? "?", duration: compLength(rc.taus), masterGain: 1, groupGain: 1, tracks };
}
