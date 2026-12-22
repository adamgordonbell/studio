/** source-model.test.ts — which files a reference plays, before and after an edit (lib/fst/source-model.ts). */
import { describe, it, expect } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { sourceModel, type SourceModel } from "../lib/fst/source-model.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { asSeq } from "../lib/clock-types.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";

const doc = loadDoc();
const project = resolveProject(doc);
const pcm = new Map(project.tracks.map((t) => [t.mediaRef.id, `/pcm/${t.scene.name}.f32`]));
const mainRef = project.sequences[0].mediaRef.id;
const loaded = sourceModel(project, pcm, "load");

describe("the source model", () => {
  it("a sequence ref plays its tracks, through their taus", () => {
    expect(loaded.refSources.get(mainRef)?.map((t) => t.path)).toEqual(project.sequences[0].tracks.map((t) => `/pcm/${t.scene.name}.f32`));
    expect(loaded.trackSources.every((t) => t.taus.length > 0)).toBe(true);
  });

  // What the lanes draw from after an edit the page made itself: no /doc request follows to source them again.
  it("an edit keeps a narration clip on its own file, and takes the edited track's new taus", () => {
    const narration = [{ path: "/pcm/narration.f32", taus: [] }];
    const refSources = new Map([...loaded.refSources, ["narration-ref", narration]]);
    const edited = resolveProject(applyEdits(project, buildFstEdits(project, { op: "redact", speaker: "adam", s0: asSeq(5665), s1: asSeq(5666), seqCoord: true }), { share: true }).doc);
    const after = sourceModel(edited, pcm, "edit", { refSources, twins: false });
    expect(after.refSources.get("narration-ref")).toEqual(narration);
    const adam = (m: SourceModel) => m.refSources.get(mainRef)!.find((t) => t.path.includes("adam"))!.taus;
    expect(adam(after)).not.toEqual(adam(loaded));
  });

  it("a sequence the project no longer has is dropped; over twins the one out of scope stays", () => {
    const gone = [{ path: "/pcm/other.f32", taus: loaded.trackSources[0].taus }];
    const held = (twins: boolean) => ({ refSources: new Map([...loaded.refSources, ["other-seq", gone]]), twins });
    expect(sourceModel(project, pcm, "edit", held(false)).refSources.has("other-seq")).toBe(false);
    expect(sourceModel(project, pcm, "edit", held(true)).refSources.get("other-seq")).toEqual(gone);
  });

  it("a track whose timeline is missing is an error, not its raw audio", () => {
    const [t, ...rest] = project.tracks;
    const bare = { ...project, tracks: [{ ...t, scene: { ...t.scene, timeline: undefined } }, ...rest] } as unknown as typeof project;
    expect(() => sourceModel(bare, pcm, "edit")).toThrow(/has no scene timeline taus/);
  });
});
