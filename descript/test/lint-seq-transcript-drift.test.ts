/** seq-transcript-drift: a sequence's combined text against the transcript file it should match. */
import { asRef } from "../lib/clock-types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerTranscript, transcriptPathFor, draftPathFor } from "../lib/build/draft-registry.js";
import { seqTranscriptDriftRule } from "../lib/lint/rules/seq-transcript-drift.js";
import { lintInputs } from "../lib/lint/inputs.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import type { DescriptDocument, AlignmentWord } from "../lib/types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "seq-tr-"));

/** Two tracks; combined: adam "alpha bravo charlie", then don "echo foxtrot". */
function load(): DescriptDocument {
  const w = (word: string, start: number, spk: string): AlignmentWord => ({ word, startTime: start, endTime: start + 0.3, speaker: { speakerId: spk } });
  const tl = (text: string, ref: string, id: string) => ({ id: `${id}-tl`, superTau: { id: `${id}-st`, taus: [Object.assign(makeTau({ text, mediaRefId: ref, offset: asRef(0), duration: 12 }), { id: `${id}-tau` })] } });
  const a = [w("alpha", 0, "spkA"), w("bravo", 0.4, "spkA"), w("charlie", 1.0, "spkA")];
  const b = [w("echo", 2.0, "spkB"), w("foxtrot", 2.4, "spkB")];
  const ref = (id: string, alignment: AlignmentWord[], trackSceneIds?: string[]) => ({ id, audio: { duration: 12, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } });
  const doc = {
    documentVersion: 1,
    projectId: "p",
    voices: [
      { id: "spkA", name: "adam" },
      { id: "spkB", name: "don" },
    ],
    mediaLibrary: { mediaRefs: [ref("trkA", a), ref("trkB", b), ref("combined", [...a, ...b], ["sceneA", "sceneB"])] },
    compositions: [],
    sequenceScenes: [
      { id: "sceneA", name: "sceneA", type: "sequence", timeline: tl("alpha bravo charlie\n", "trkA", "sceneA") },
      { id: "sceneB", name: "sceneB", type: "sequence", timeline: tl("echo foxtrot\n", "trkB", "sceneB") },
    ],
    transcripts: [
      { id: "tA", name: "trkA", type: "transcript", transcriptVoiceoverRefId: "trkA", timeline: tl("alpha bravo charlie\n", "trkA", "tA") },
      { id: "tB", name: "trkB", type: "transcript", transcriptVoiceoverRefId: "trkB", timeline: tl("echo foxtrot\n", "trkB", "tB") },
      { id: "tC", name: "main", type: "transcript", transcriptVoiceoverRefId: "combined", timeline: tl("alpha bravo charlie echo foxtrot\n", "combined", "tC") },
    ],
  } as unknown as DescriptDocument;
  const project = resolveProject(doc);
  rebuildSequenceFromTracks(project, project.sequences[0]);
  return doc;
}
const run = (md: string) => {
  const file = path.join(tmp(), "transcript.md");
  fs.writeFileSync(file, md);
  return seqTranscriptDriftRule.check(lintInputs({ doc: load(), transcripts: { main: file } }));
};

describe("transcript registry", () => {
  it("keeps a sequence's transcript apart from a composition of the same name", () => {
    const dir = tmp();
    const file = path.join(dir, "transcript.md");
    fs.writeFileSync(file, "");
    registerTranscript("p1", "main", file, dir);
    expect(transcriptPathFor("p1", "main", dir)).toBe(file);
    expect(draftPathFor("p1", "main", dir)).toBeNull();
  });
});

describe("seq-transcript-drift", () => {
  it("is silent when the file says what the sequence says, whatever the punctuation", () => {
    expect(run("> adam: Alpha, bravo charlie.\n\n> don: Echo foxtrot!\n")).toEqual([]);
  });

  it("reports a word only the transcript has, and one only the sequence has", () => {
    const issues = run("> adam: alpha bravo zulu charlie\n\n> don: echo\n");
    expect(issues.map((i) => [i.data.transcriptWords, i.data.sequenceWords])).toEqual([
      ["zulu", ""],
      ["", "foxtrot"],
    ]);
    expect(issues[0].data.seqStart).toBe(1.0);
    expect(issues[0].message).toContain("adam");
  });

  it("reports a turn given to the other speaker", () => {
    const issues = run("> adam: alpha bravo charlie echo\n\n> don: foxtrot\n");
    expect(issues).toHaveLength(1);
    expect(issues[0].data).toMatchObject({ transcriptWords: "echo", sequenceWords: "echo" });
  });

  it("does not report spelling", () => {
    expect(run("> adam: alpha bra-vo charlie\n\n> don: echo foxtrot\n")).toEqual([]);
  });

  it("asks whether it is the right file when most of it differs", () => {
    const issues = run("> adam: one two three four five six seven eight nine ten eleven twelve\n");
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain("more than half");
  });

  it("is silent with no transcript recorded", () => {
    expect(seqTranscriptDriftRule.check(lintInputs({ doc: load(), transcripts: {} }))).toEqual([]);
  });
});
