/**
 * copied-recording.test.ts — recordings taken from one project into another with their words
 * (`create` and `add-media` with --from): lib/copied-recording.ts makes them, lib/arrived-recording.ts
 * puts them in the document. The requests are in media-into-project.test.ts.
 *
 * The source is episode 116 (two people, and two narration recordings) with five of its minutes left,
 * so the file costs the reading of the backup; what is claimed does not depend on the length.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { addArrivedRecordings, type ArrivedRecording } from "../lib/arrived-recording.js";
import { copiedRecording, pickRecordings, recordingsOf, speakersOf } from "../lib/copied-recording.js";
import { addSequence, changedObjects, existingObjects, planAddSequenceFrom, type AddSequenceResult } from "../lib/add-sequence.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { WHOLE_DOCUMENT, walkIds } from "../lib/doc-references.js";
import { saveFindings } from "../lib/store/project-store.js";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib.js";
import type { DescriptDocument, MediaRef } from "../lib/types.js";
import { backupDoc } from "./fixture-docs.js";
import { sliceOf } from "./ui-edit-slice.js";

const PAIR = ["matt-50p-bg-10p.wav", "adam-50p-bg-10p.wav"];
const NARRATION = "Adam Bell-3-esv2-50p-bg-10p.wav";
const NO_VOICE = "adam-bell-2-compress.wav"; // no voice of its own, its words given to two or to nobody

const counter = (prefix: number) => {
  let n = 0;
  return () => `00000000-0000-4000-8${String(prefix).padStart(3, "0")}-${String(++n).padStart(12, "0")}`;
};
const wordsOf = (ref: MediaRef) => (ref.voiceover?.metadata?.alignment ?? []).map((w) => [w.word, w.startTime, w.endTime]);
const named = (doc: DescriptDocument, name: string) => doc.mediaLibrary.mediaRefs.find((r) => r.displayName === name)!;
/** Every id the document defines or points to. */
const idsIn = (doc: DescriptDocument): Set<string> => {
  const ids = new Set<string>();
  walkIds(WHOLE_DOCUMENT, doc, (_, id) => void ids.add(id));
  return ids;
};

let source: DescriptDocument;
let blank: DescriptDocument;
let made: { doc: DescriptDocument; name: string; added: AddSequenceResult };
const mint = counter(1);
const take = (names: string[], speakers: string[] = []): ArrivedRecording[] =>
  pickRecordings(source, names).map((r, i) => copiedRecording(source, r, { speaker: speakers[i], mintId: mint }));
/** What a new sequence over the same whole recordings says in the project they come from. */
const inSource = (sequence: string) => {
  const project = resolveProject(source);
  return addSequence(project, { ...planAddSequenceFrom(project, { name: "again", from: sequence }).spec, mintId: counter(2) });
};

beforeAll(async () => {
  source = sliceOf(await backupDoc("116/116.debackup"), [[0, 180], [3000, 3120]]);
  blank = await backupDoc("120/120-blank.debackup");
  made = addArrivedRecordings(blank, take(PAIR), { replaces: blank.compositions[0].id, mintId: mint });
});

describe("two recordings into a new project", () => {
  it("the sequence says what one over the same recordings says in their own project", () => {
    const there = inSource("Matt and Adam");
    expect(there.text.length).toBeGreaterThan(1000);
    expect(made.added.text).toBe(there.text);
    expect(wordsOf(made.added.sequence.mediaRef)).toEqual(wordsOf(there.sequence.mediaRef));
    expect(made.name).toBe("Matt and Adam");
  });

  it.each(PAIR)("%s has its words, its loudness and its asset", (name) => {
    // the source as every load reads it: a word stored longer than two seconds is cut (load-heals.ts)
    const [was, is] = [named(resolveProject(source).doc, name), named(made.doc, name)];
    expect(wordsOf(is).length).toBeGreaterThan(20);
    expect(wordsOf(is)).toEqual(wordsOf(was));
    expect(is.audio!.energies).toEqual(was.audio!.energies);
    expect([is.assetGuid, is.assetJson]).toEqual([was.assetGuid, was.assetJson]);
    const text = (doc: DescriptDocument, ref: MediaRef) => doc.transcripts.find((t) => t.transcriptVoiceoverRefId === ref.id)!.timeline.superTau.taus[0].text.string.trim();
    expect(text(made.doc, is)).toBe(text(source, was));
  });

  it("every id is new", () => {
    const theirs = idsIn(source);
    // an id the format fixes ("sequences", "composition-root") is in every document
    const fixed = idsIn(blank);
    expect([...idsIn(made.doc)].filter((id) => theirs.has(id) && !fixed.has(id) && /^[0-9a-f-]{36}$/.test(id))).toEqual([]);
  });

  it("the save gate passes, and the project resolves with nothing left out", () => {
    expect(saveFindings(blank, made.doc)).toEqual([]);
    expect(validateDocumentDeep(made.doc).errors).toEqual([]);
    const project = resolveProject(made.doc);
    expect(project.leftOut).toEqual([]);
    expect(project.sequences.map((s) => s.tracks.length)).toEqual([2]);
    expect(project.compositions.map((c) => c.composition.name)).toEqual(["Matt and Adam"]);
  });

  it("neither document it was given is changed, and what arrived is not shared with the source", () => {
    expect(blank.mediaLibrary.mediaRefs).toEqual([]);
    expect(named(made.doc, PAIR[0]).voiceover!.metadata!.alignment![0]).not.toBe(named(source, PAIR[0]).voiceover!.metadata!.alignment![0]);
    expect(recordingsOf(source).length).toBeGreaterThan(3);
  });
});

describe("a narration recording into that project, as a second sequence", () => {
  let second: typeof made;
  beforeAll(() => {
    second = addArrivedRecordings(made.doc, take([NARRATION], ["Host"]), { sequenceName: "Narration", mintId: mint });
  });

  it("says what its sequence says in its own project, under the name and speaker given", () => {
    expect(second.added.text).toBe(inSource("Adam Bell-3-esv2-50p-bg-10p sequence").text);
    expect(wordsOf(named(second.doc, NARRATION))).toEqual(wordsOf(named(resolveProject(source).doc, NARRATION)));
    expect(second.added.sequence.tracks.map((t) => t.scene.name)).toEqual(["Host"]);
    expect(second.doc.compositions.map((c) => c.name)).toEqual(["Matt and Adam", "Narration"]);
  });

  it("leaves what was there as it was, and passes the save gate", () => {
    expect(changedObjects(existingObjects(made.doc), second.doc)).toEqual([]);
    expect(saveFindings(made.doc, second.doc)).toEqual([]);
    expect(resolveProject(second.doc).sequences.map((s) => s.tracks.length)).toEqual([2, 1]);
  });

  it("refuses a recording the project has already", () => {
    expect(() => addArrivedRecordings(second.doc, take([NARRATION]), { mintId: mint })).toThrow(/is in the project already, as "Adam Bell-3-esv2-50p-bg-10p\.wav".*add-sequence/);
  });
});

it("a recording with no voice of its own gets the one most of its words are given to, for all of them", () => {
  const ref = named(source, NO_VOICE);
  expect(ref.audio!.defaultVoiceId).toBeUndefined();
  expect(speakersOf(source, ref)[0]).toBe("Narrrator");
  const { doc } = addArrivedRecordings(blank, take([NO_VOICE]), { mintId: mint });
  expect(doc.voices!.map((v) => v.name)).toEqual(["Narrrator"]);
  expect(new Set(named(doc, NO_VOICE).voiceover!.metadata!.alignment!.map((w) => w.speaker?.speakerId))).toEqual(new Set([doc.voices![0].id]));
});

it("nothing that names another object of the source goes along", () => {
  const [r] = pickRecordings(source, [PAIR[0]]);
  const audio = { ...r.ref.audio, roomtoneRequested: true, roomtoneRefId: "room", defaultGain: 0.9, LEGACY_perChannelRefs: ["x"], analyses: { bleedV2: [] } };
  const { ref } = copiedRecording(source, { ...r, ref: { ...r.ref, audio } }, { mintId: mint }).unlisted;
  expect(ref.audio).toMatchObject({ roomtoneRequested: false, defaultGain: 0.9 });
  for (const gone of ["roomtoneRefId", "LEGACY_perChannelRefs", "analyses"]) expect(ref.audio).not.toHaveProperty(gone);
});

describe("which recording a name means", () => {
  const pick = (...names: string[]) => pickRecordings(source, names).map((r) => r.name);
  it("the exact name beats one that contains it", () => expect(pick("Adam Bell")).toEqual(["Adam Bell"]));
  it("else the only one containing it, in the order typed", () => expect(pick("ADAM-50p", "matt")).toEqual([PAIR[1], PAIR[0]]));
  it("none: lists what there is, no sequence among them", () => {
    expect(() => pick("Kate")).toThrow(/no recording is called "Kate"\. Recordings:\n {2}matt-50p-bg-10p\.wav {2}\(126\.9 min, \d+ words\)/);
    expect(() => pick("Matt and Adam")).toThrow(/no recording is called/);
  });
  it("several: lists those only", () => {
    expect(() => pick("Adam Bell-")).toThrow(/"Adam Bell-" means 2 recordings:\n {2}Adam Bell-1[^\n]*\n {2}Adam Bell-3[^\n]*$/);
  });
  it("the same one twice", () => expect(() => pick("matt", PAIR[0])).toThrow(/already named: matt-50p-bg-10p\.wav/));
});
