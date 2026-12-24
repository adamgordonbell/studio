/**
 * Rule: doc-duplicate-id
 *
 * An id that more than one object of the document has. One finding an id, however many have it, with the
 * kind of thing it is as its `category`. What has an id, and which kinds the app lets share one, is the
 * app's own table (lib/doc-references.ts).
 *
 *   tau         a clip. Every edit names its clip by id, so it lands on whichever copy comes first: on
 *               2026-07-17 a 0.12 s silence went to the wrong copy and put 232 s of repeated material into
 *               one track. Not mended here: markers and cards name clips by id, so
 *               cli/fix-dup-tau-ids.ts does it deliberately.
 *   scene       a composition, transcript, track, pinned layer, replaced clip, or recording. Layers, clips
 *               and folders look it up by id and take the first. No repair: every reference would have to
 *               be sorted out by hand.
 *   card-layer  The app refuses the document at load, and every edit then fails behind "There was an error
 *               changing the text". Copying a composition made them until 2026-09-26. The repair gives
 *               every layer but the first an id of its own.
 *   marker      The app refuses the document, and our own rewrite of a heading finds its marker by id
 *               (lib/markers.ts). No repair.
 *   effect      The app accepts it (older builds refused every edit over one). A warning, repaired as a
 *               card layer is. Copying a composition made them until 2026-08-03.
 *   other       Anything else the app refuses to see twice: cards, pins, folders, voices, two objects of
 *               different types. No repair.
 */

import { defineRule, type Issue, type Repair } from "../types.js";
import { staged } from "../inputs.js";
import { duplicatesIn, idPlaces, type IdPlace } from "../../duplicate-ids.js";
import { ALL_SCENES, documentScenes, sceneLabel } from "../../doc-scenes.js";
import type { DescriptDocument } from "../../types.js";

export type IdKind = "tau" | "scene" | "card-layer" | "marker" | "effect" | "other";

/** Whether the save gate refuses a shared id of the kind though the project already had it: most edits name
 *  their clip by id, and a lookup that goes to the wrong object spoils the save. Of the others the app's own
 *  check, which the gate runs too, refuses a new one, and none of an effect's. */
export const REFUSED_EVEN_WHEN_OLD: Readonly<Record<IdKind, boolean>> = { tau: true, scene: true, "card-layer": true, marker: false, effect: false, other: false };

const KIND_OF: Readonly<Record<string, IdKind>> = {
  tau: "tau",
  cardLayer: "card-layer",
  marker: "marker",
  effect: "effect",
  composition: "scene",
  transcript: "scene",
  sequenceTrack: "scene",
  pinTrack: "scene",
  restorableTrack: "scene",
  mediaReference: "scene",
};

/** The kind that two of the objects are, the ones refused even when old first; "other" when no two are of one. */
function kindOf(places: readonly IdPlace[]): IdKind {
  const kinds = places.map((p) => KIND_OF[p.type] ?? "other");
  const twice = kinds.filter((k, i) => kinds.indexOf(k) !== i);
  return twice.find((k) => REFUSED_EVEN_WHEN_OLD[k]) ?? twice.at(0) ?? "other";
}

export interface DocDuplicateIdPayload {
  category: IdKind;
  id: string;
  occurrences: number;
}

/** Where an object is, in words: a clip by its scene and place, a scene by its list and name, anything else
 *  by its path. */
function placeIn(doc: DescriptDocument): (p: IdPlace) => string {
  const scenes = new Map<object, string>(documentScenes(doc, ALL_SCENES).map((s) => [s.scene, sceneLabel(s)]));
  return ({ path, type }) => {
    let at: unknown = doc, scene: string | undefined;
    for (const k of path) {
      at = (at as Record<string | number, unknown>)[k];
      scene ??= scenes.get(at as object);
    }
    if (type === "tau") return `${scene}[${path.at(-1)}]`;
    const text = path.map((k) => (typeof k === "number" ? `[${k}]` : `.${k}`)).join("").slice(1);
    const name = KIND_OF[type] === "scene" ? (at as { name?: string }).name : undefined;
    return name ? `${text} "${name}"` : text;
  };
}

function says(kind: IdKind, id: string, places: readonly IdPlace[], at: string): string {
  switch (kind) {
    case "tau": return `tau id ${id.slice(0, 8)} duplicated: ${at} — edits targeting it land on the wrong copy; repair with fix-dup-tau-ids before editing near any`;
    case "scene": return `id ${id.slice(0, 8)} used by ${at} — references to it resolve to whichever comes first`;
    case "card-layer": return `card layer id ${id} appears ${places.length}× — Descript rejects the whole project ("DocumentInvalidError: Multiple cardLayer objects with the same id"); at ${at}`;
    case "effect": return `effect id ${id} appears ${places.length}×; Descript accepts that, and an edit that finds the effect by id reaches the first; at ${at}`;
    case "marker": return `marker id ${id} appears ${places.length}×: Descript refuses the document; at ${at}`;
    case "other": return `${[...new Set(places.map((p) => p.type))].sort().join(" and ")} id ${id} appears ${places.length}×: Descript refuses the document; at ${at}`;
  }
}

export const docDuplicateIdRule = defineRule({
  name: "doc-duplicate-id",
  description:
    "An id that two objects of the document share: clips, scenes and recordings, card layers, markers, effects, or any other the app gives one. Edits and lookups reach the first; the app refuses the document over any but an effect's. Fix gives card layers and effects ids of their own; cli/fix-dup-tau-ids.ts does clips.",

  check(inp) {
    const { doc } = inp;
    // nearly all of a document is outside its compositions, and a composition edit leaves that alone
    const below = staged(inp, "doc-duplicate-id:below-compositions", () => idPlaces({ ...doc, compositions: undefined }));
    const found = duplicatesIn(idPlaces({ compositions: doc.compositions }), below);
    if (found.length === 0) return [];
    const place = placeIn(doc);
    return found.map(({ id, places }): Issue<"doc-duplicate-id"> => {
      const category = kindOf(places);
      return {
        rule: "doc-duplicate-id",
        severity: category === "effect" ? "warn" : "error",
        message: says(category, id, places, places.map(place).join(" and ")),
        subject: { is: "id", id },
        fixable: (category === "effect" || category === "card-layer") && places.every((p) => KIND_OF[p.type] === category),
        data: { category, id, occurrences: places.length },
      };
    });
  },
});

export const docDuplicateIdRepair: Repair<"doc-duplicate-id"> = {
  on: "project",
  edits: (_project, issues) => issues.map(({ data: { category, id } }) =>
    category === "effect" ? { type: "remintDuplicateEffectIds", effectId: id } : { type: "remintDuplicateCardLayerIds", layerId: id }),
};
