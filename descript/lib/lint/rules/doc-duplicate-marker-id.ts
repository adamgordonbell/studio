/**
 * Rule: doc-duplicate-marker-id
 *
 * Two markers anywhere in the document sharing one `id`. The app's document check refuses it, as it
 * does two card layers of one id (doc-duplicate-card-layer-id), and our own rewrite of a marker's
 * heading finds the marker by its id (lib/markers.ts).
 *
 * No fix. The save gate refuses a new one through the app's own check (lib/app-validate.ts), so this
 * rule is what shows one a project already has.
 */

import { defineRule, type Issue } from "../types.js";
import { duplicateIds } from "../inputs.js";
import type { EachWithId } from "../../duplicate-ids.js";
import { isMarkerComponent, type TrackComponentEntry } from "../../types.js";

/** Every marker of the document's scene lists: only a scene's own `noAudioTrack` holds them. */
const eachMarker: EachWithId = (doc, path, visit) => {
  for (const [key, scenes] of Object.entries(doc as Record<string, unknown>)) {
    if (!Array.isArray(scenes)) continue;
    scenes.forEach((scene: { timeline?: { noAudioTrack?: { components?: TrackComponentEntry[] } } } | null, si) =>
      scene?.timeline?.noAudioTrack?.components?.forEach((c, ci) => {
        if (isMarkerComponent(c)) visit(c, `${path}.${key}[${si}].timeline.noAudioTrack.components[${ci}]`);
      }));
  }
};

export interface DocDuplicateMarkerIdPayload {
  markerId: string;
  occurrences: number;
}

export const docDuplicateMarkerIdRule = defineRule({
  name: "doc-duplicate-marker-id",
  description: "Two markers share one id: Descript refuses the document (Multiple marker objects with the same id).",

  check(inp) {
    return duplicateIds(inp, "doc-duplicate-marker-id:below-compositions", eachMarker).map(({ id, paths }): Issue<"doc-duplicate-marker-id"> => ({
      rule: "doc-duplicate-marker-id",
      severity: "error",
      message: `marker id ${id} appears ${paths.length}×: Descript refuses the document; at ${paths.join(" and ")}`,
      subject: { is: "id", id },
      fixable: false,
      data: { markerId: id, occurrences: paths.length },
    }));
  },
});
