/** ui-edit-sections.ts — the ui-edit fixture with heading markers: a short one, one far too long for
 *  any place it is shown, one with the hashes older builds left in, and a stretch before the first. */
import { readFileSync } from "fs";
import { gunzipSync } from "zlib";
import { UI_EDIT_FIXTURE, writeGeneratedFixture } from "./ui-edit-bleed.js";
import type { DescriptDocument, MarkerComponent } from "../lib/types.js";

export const LONG_HEADING = "How a Backgammon Program That Taught Itself in a Basement at IBM Went On to Unsettle Everybody Who Thought They Understood the Game, Twice Over";
export const HEADINGS = ["Go", LONG_HEADING, "## The Bitter Lesson"];

/** Pure: the input is not changed. */
export function withSections(input: DescriptDocument): DescriptDocument {
  const doc = structuredClone(input), comp = doc.compositions.find((c) => c.name === "ui-edit-fixture")!;
  const taus = comp.timeline!.superTau!.taus.filter((t) => !t.isBlocked), step = Math.floor(taus.length / (HEADINGS.length + 1));
  const components = HEADINGS.map((text, i): MarkerComponent => ({
    type: "markerComponent", id: `00000000-0000-4000-8002-${String(i + 1).padStart(12, "0")}`, text, tauAnchor: { tauId: taus[(i + 1) * step].id, location: 0 },
    offsetFromBaseTime: 0 as MarkerComponent["offsetFromBaseTime"], offsetFromAnchor: 0, sortTiebreaker: 0.003 + i / 1000, isBlocked: false, baseType: "marker", shortName: "",
  }));
  const track = comp.timeline!.noAudioTrack!;
  track.components = [...(track.components ?? []), ...components];
  return doc;
}

/** The fixture with the headings, on disk for the offline server. Returns the path. */
export const writeSectionsFixture = (): string =>
  writeGeneratedFixture("sections", withSections(JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString()) as DescriptDocument));
