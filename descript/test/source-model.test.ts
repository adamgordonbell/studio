/** source-model.test.ts — which files a reference plays (lib/fst/source-model.ts). */
import { describe, it, expect } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { sourceModel } from "../lib/fst/source-model.js";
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

  it("a track whose timeline is missing is an error, not its raw audio", () => {
    const [t, ...rest] = project.tracks;
    const bare = { ...project, tracks: [{ ...t, scene: { ...t.scene, timeline: undefined } }, ...rest] } as unknown as typeof project;
    expect(() => sourceModel(bare, pcm, "edit")).toThrow(/has no scene timeline taus/);
  });
});
