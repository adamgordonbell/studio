/**
 * doc-scenes.ts — the one walk over the scenes of a document, and over their clips.
 *
 * Five lists of a document hold clips, and the app checks all five (lib/app-validate.ts). Code that
 * walked two or three of them is where stale layers came from: a pinned layer kept its old words
 * and its old span after every edit that moved or re-spelt what it plays. So a caller names the
 * kinds it means, every time: there is no default to forget.
 *
 *   in      a raw document (never a resolved, scope-filtered project) and the kinds of scene
 *   out     the scenes of those kinds, in the app's order, each with its clips (live objects)
 *   owns    which lists there are, their order, what a missing list or timeline reads as
 *   not     words, clocks, edits
 *
 * PURE: imports types only, so any layer can use it.
 */
import type { DescriptDocument, SceneBase, Tau } from "./types.js";

/** The lists of a document that hold scenes, in the order the app walks them (990643 `ow`), and
 *  the kind of scene in each. */
const LISTS = {
  compositions: "composition",
  transcripts: "transcript",
  sequenceScenes: "track",
  pinScenes: "pin",
  restorableScenes: "restorable",
} as const;
type SceneList = keyof typeof LISTS;
export type SceneKind = (typeof LISTS)[SceneList];
export const ALL_SCENES: readonly SceneKind[] = Object.values(LISTS);

/** The scenes that play what a sequence or a recording holds, with text of their own to keep true:
 *  a composition, a layer pinned to one, a replaced clip kept to be restored. */
export const PLAYING_SCENES: readonly SceneKind[] = ["composition", "pin", "restorable"];

export interface SceneEntry {
  kind: SceneKind;
  scene: SceneBase;
  /** its clips: the scene's own array, or an empty one when it has no timeline */
  taus: Tau[];
}

/** Every scene of the document of these kinds, in the app's order. */
export function documentScenes(doc: DescriptDocument, kinds: readonly SceneKind[]): SceneEntry[] {
  return (Object.keys(LISTS) as SceneList[])
    .filter((list) => kinds.includes(LISTS[list]))
    .flatMap((list) => ((doc[list] ?? []) as SceneBase[]).map((scene) => ({ kind: LISTS[list], scene, taus: (scene.timeline as Partial<SceneBase["timeline"]> | undefined)?.superTau?.taus ?? [] })));
}

/** What to call a scene in a message. */
export function sceneLabel({ kind, scene }: SceneEntry): string {
  const id = ((scene.id as string | undefined) ?? "?").slice(0, 8);
  switch (kind) {
    case "composition": return `composition "${scene.name ?? "?"}"`;
    case "transcript": return `transcript ${((scene as { transcriptVoiceoverRefId?: string }).transcriptVoiceoverRefId ?? "?").slice(0, 8)}`;
    case "track": return `track scene ${id}`;
    case "pin": return `pinned layer "${scene.name}" ${id}`;
    case "restorable": return `restorable scene ${id}`;
  }
}
