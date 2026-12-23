/** From the id, recording or speaker an edit names to the one clip or track it means (lib/address.ts). */
import { describe, expect, it } from "vitest";
import { clipAt, resolveTrack } from "../lib/address.js";
import { asRef, asTrack } from "../lib/clock-types.js";
import { ALL_SCENES, documentScenes } from "../lib/doc-scenes.js";
import { computeAppliedLanes } from "../lib/fst/action-log.js";
import { buildTrackRedactEdit } from "../lib/fst/edits.js";
import { trackById } from "../lib/id-types.js";
import { resolveProject } from "../lib/resolve-project.js";
import { saveSourceAnchors } from "../lib/store/anchors.js";
import { FIXTURES, HOST, marker, SAID, SEQ, silenceInPlace, TWIN } from "./edit-table-fixtures.js";
import { must } from "../lib/maps.js";

describe.each(Object.entries(FIXTURES))("%s", (_, make) => {
  const project = resolveProject(make());

  it("a clip's id is that clip, on the timeline that holds it, and on no other", () => {
    for (const { kind, scene, taus } of documentScenes(project.doc, ALL_SCENES)) {
      for (const [index, tau] of taus.entries()) {
        const at = clipAt(project, tau.id);
        if (kind !== "track" && kind !== "composition") { expect(at).toHaveProperty("reason"); continue; }
        expect(at).toMatchObject({ addr: { on: kind === "track" ? "track" : "comp", id: scene.id }, index });
        expect("reason" in at || (at.tau === tau && at.taus === taus)).toBe(true);
      }
    }
  });

  it("an id two clips hold is refused, wherever the two are", () => {
    const all = documentScenes(project.doc, ALL_SCENES).filter((s) => s.taus.length > 0);
    for (const one of all) {
      for (const other of all.filter((s) => s !== one)) {
        const was = other.taus[0].id;
        other.taus[0].id = one.taus[0].id;
        expect(clipAt(project, one.taus[0].id)).toHaveProperty("reason", expect.stringContaining("matches 2 taus"));
        other.taus[0].id = was;
      }
    }
  });

  it("a recording or a speaker is a track when one track has it, and refused when two do", () => {
    for (const t of project.tracks) {
      const sharers = project.tracks.filter((o) => o.mediaRef.id === t.mediaRef.id);
      const r = resolveTrack(project, trackById(t.mediaRef.id));
      if (sharers.length === 1) expect(r).toBe(t);
      else expect(r).toHaveProperty("reason", expect.stringContaining("--sequence"));
    }
  });
});

describe("two sequences over the same recordings", () => {
  // a word the first sequence does not play and the second does
  const word = must(SAID.find((s) => s.start > 1 && s.start < 5 && s.speaker === "v-host"), "a word of the host's");
  const cutIn = (seq: string) => {
    const doc = FIXTURES.twins();
    silenceInPlace(doc, `${seq}-host`, word.start - 0.05, word.end + 0.05);
    return doc;
  };

  it("silencing a word in one records that word for the undo, though the other has cut it", () => {
    const project = resolveProject(cutIn(SEQ));
    const { audioSegment: a } = must(project.doc.sequenceScenes?.find((s) => s.id === `${TWIN}-host`), "the twin's track").timeline.superTau.taus[0];
    const from = word.start - 0.02, to = word.end + 0.02;
    const [lane] = computeAppliedLanes(project, [{ type: "replaceTau", tauId: `${TWIN}-host-clip`, newTaus: [
      { mediaRefId: HOST, offset: asRef(0), duration: from }, { gain: 0, duration: to - from }, { mediaRefId: HOST, offset: asRef(to), duration: must(a, "sound").duration - to },
    ] }]);
    expect(lane).toMatchObject({ kind: "silence", text: [word.text] });
  });

  it("a marker on a track is saved by the word it is on in that sequence, whichever comes last", () => {
    for (const seq of [SEQ, TWIN]) {
      const doc = cutIn(seq === SEQ ? TWIN : SEQ);
      const { timeline } = must(doc.sequenceScenes?.find((s) => s.id === `${seq}-host`), "the track");
      const text = timeline.superTau.taus[0].text.string;
      timeline.noAudioTrack = { components: [marker("m", `${seq}-host-clip`, "Here", 0.5, text.indexOf(word.text))] } as never;
      const saved = saveSourceAnchors(resolveProject(doc)).find((s) => s.component.id === "m");
      expect(saved?.sourceTime, seq).toBe(word.start);
    }
  });

  it("an edit that names a track by its recording is refused, not made in the first", () => {
    const project = resolveProject(FIXTURES.twins());
    expect(() => buildTrackRedactEdit(project, { op: "redact", clock: "track", track: trackById(project.tracks[0].mediaRef.id), s0: asTrack(word.start), s1: asTrack(word.end) }))
      .toThrow(/2 tracks are .*--sequence/);
  });
});
