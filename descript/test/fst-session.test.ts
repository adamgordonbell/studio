/** The open project's head, and its views over sequence twins (cli/fst/session.ts). */
import { describe, expect, it } from "vitest";
import { filesOfTracks, headNumbers, Session } from "../cli/fst/session.js";
import { asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { compositionScope } from "../lib/sequence-twins.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { CUT as COMP, FIXTURES } from "./edit-table-fixtures.js";
import { TWIN, withTwin } from "./ui-edit-twins.js";

const doc = FIXTURES.plain();
const twins = withTwin(doc);

function open(d: DescriptDocument, numbers = headNumbers()("p")): Session {
  const { scope } = compositionScope(d, COMP);
  const project = resolveProject(d, scope && { scope });
  const pcm = new Map(resolveProject(d).tracks.map((t) => [t.mediaRef.id as string, `/pcm/${t.mediaRef.id}`]));
  return new Session(d, numbers, { projectId: "p", name: "P", compNames: d.compositions.map((c) => c.name!), srcNames: [], pcmByTrack: pcm, warnings: [], opening: { name: COMP, scope, project } });
}
const muted = (s: Session, comp?: string) => {
  const { view } = s.at(comp);
  s.move(applyEdits(view.project, buildFstEdits(view.project, { op: "redact", clock: "seq", track: trackByName(asTrackName("host")), s0: asSeq(1), s1: asSeq(2) }), { share: true }).doc, view);
};

describe("the head", () => {
  it("moves with its number and hash, and what was derived from it follows", () => {
    const s = open(doc);
    const { view } = s.shown;
    const was = { hash: s.hash(), seq: s.seq, project: view.project, taus: view.sources.trackSources[0].taus };
    muted(s);
    expect(s.seq).toBe(was.seq + 1);
    expect(s.hash()).not.toBe(was.hash);
    expect(view.project.doc).toBe(s.doc);
    expect(view.sources.trackSources.map((t) => t.taus)).not.toContain(was.taus);
  });

  it("a document that cannot be drawn throws, and nothing has moved", () => {
    const s = open(doc);
    const was = { doc: s.doc, seq: s.seq, project: s.shown.view.project };
    const bare = { ...doc, sequenceScenes: [null] } as unknown as DescriptDocument;
    expect(() => s.move(bare)).toThrow();
    expect([s.doc === was.doc, s.seq, s.shown.view.project === was.project]).toEqual([true, was.seq, true]);
  });

  it("numbers go on over a load: a page takes a lower one for old news", () => {
    const numbers = headNumbers();
    muted(open(doc, numbers("p")));
    expect([open(doc, numbers("p")).seq, open(doc, numbers("q")).seq]).toEqual([2, 0]);
  });
});

describe("narration", () => {
  // The page draws an edit itself: no /doc follows that could source the clip's file again.
  it("keeps its own file after an edit", async () => {
    const s = open(doc);
    const { view } = s.shown;
    const guid = "its-own-file";
    const ref = "narration-ref";
    const withRef = { ...view.project, mediaRefById: new Map([...view.project.mediaRefById, [ref as never, { assetGuid: guid } as never]]) };
    const asked = { project: withRef, sources: view.sources } as unknown as typeof view;
    await s.sourceRefs(asked, { taus: [{ audioSegment: { mediaRefId: ref } }], composition: { name: "n", timeline: {} } } as never, async (g) => `/pcm/${g}`);
    const own = [{ path: `/pcm/${guid}`, taus: [] }];
    expect(s.sourcesFor(ref)).toEqual(own);
    muted(s);
    expect(s.sourcesFor(ref)).toEqual(own);
    expect(s.sourcesFor("a ref whose file was not to be had")).toEqual([]);
  });
});

describe("over sequence twins", () => {
  const seqOf = (s: Session, comp: string) => s.at(comp).view.project.sequences[0].mediaRef.id;

  it("each composition is worked in within its own sequence, and naming one changes nothing for others", () => {
    const s = open(twins);
    const { shown } = s;
    expect(seqOf(s, COMP)).not.toBe(seqOf(s, TWIN));
    expect(s.at(TWIN).view).toBe(s.at(TWIN).view);
    expect(s.shown).toBe(shown);
    s.show(TWIN);
    expect(s.shown.view).toBe(s.at(TWIN).view);
  });

  it("a ref is drawn from its own sequence, whichever is shown", () => {
    const s = open(twins);
    const twinRef = seqOf(s, TWIN);
    expect(s.shown.name).toBe(COMP);
    expect(s.sourcesFor(twinRef)).toBe(s.at(TWIN).view.sources.refSources.get(twinRef));
    expect(s.sourcesFor(null)).toBe(s.shown.view.sources.trackSources);
    // a page on the other twin, asking for its own composition's
    expect([s.viewOf(null, TWIN), s.viewOf(twinRef, COMP)]).toEqual([s.at(TWIN).view, s.at(TWIN).view]);
  });

  it("an edit in one is in the document of both", () => {
    const s = open(twins);
    const { view: other } = s.at(TWIN);
    muted(s, COMP);
    expect(other.project.doc).toBe(s.doc);
    expect(other.project.sequences).toHaveLength(1);
  });
});

it("--source: a file goes to the track of its name; the others in the order given", () => {
  expect(filesOfTracks(["/t/don.wav", "/t/adam.wav"], ["adam", "Don.wav"])).toEqual([1, 0]);
  expect(filesOfTracks(["/t/adam-room.wav", "/t/adam-lav.wav"], ["adam-lav", "adam-room"]), "alike at the start").toEqual([1, 0]);
  expect(filesOfTracks(["/t/a.wav", "/t/don.wav"], ["adam", "don", ""])).toEqual([0, 1, null]);
  expect(filesOfTracks([], ["adam"])).toEqual([null]);
});
