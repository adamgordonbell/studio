/**
 * add-sequence.test.ts — `descript add-sequence` (lib/add-sequence.ts): a new sequence from the
 * recordings an existing sequence plays, and the full-sequence composition that goes with it.
 *
 * On the ui-edit fixture, whose one sequence has two tracks that were cut and spread (spacers,
 * many clips each): the new sequence gets one whole-file clip per recording, its text is the
 * current roll-up of those fresh tracks, everything that was there stays exactly as it was, the
 * save gate and the lints find nothing new, and the refusals hold. The create half (the same
 * function on freshly registered recordings) is checked on the small 120 fixture.
 *
 * "Before" is the fixture after an empty edit list: every applyEdits gives each composition the
 * start card Descript requires (ensureCompositionStartCards), and this fixture's compositions
 * lack it; a live project has it. Against that, nothing pre-existing may differ.
 */

import { asRawWords } from "../lib/text-layer.js";
import { describe, it, expect, beforeAll } from "vitest";
import { EPISODES } from "./ui-edit-slice.js";
import { backupDoc } from "./fixture-docs.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { addSequence, planAddSequenceFrom, existingObjects, changedObjects, newSequenceEdit, type AddSequenceResult, type AddSequencePlan } from "../lib/add-sequence.js";
import { lintForSave } from "../lib/save-gate.js";
import { runLint } from "../lib/lint/index.js";
import { runRule } from "../lib/lint/inputs.js";
import { seqAlignmentSourceSchemaRule } from "../lib/lint/rules/seq-alignment-source-schema.js";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib.js";
import { compareWithRollup } from "../lib/episode/return-gate.js";
import { rollUpTracks, rollupTracksOf, sourceTranscriptText } from "../lib/resolve-formatted-words.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence } from "../lib/types.js";

const counter = (prefix: number) => {
  let n = 0;
  return () => `00000000-0000-4000-8${String(prefix).padStart(3, "0")}-${String(++n).padStart(12, "0")}`;
};

const NAME = "fresh roll";

describe.each(EPISODES)("on %s", (_, on) => {
  let before: ResolvedProject;
  let old: ResolvedSequence;
  let plan: AddSequencePlan;
  let result: AddSequenceResult;

  beforeAll(() => {
    before = applyEdits(on.edit(), []);
    expect(before.sequences).toHaveLength(1);
    old = before.sequences[0];
    plan = planAddSequenceFrom(before, { name: NAME, from: sequenceLabel(old) });
    result = addSequence(before, { ...plan.spec, mintId: counter(1) }, { stripSpeakerChangeBreaks: true });
  });

  describe("add-sequence on a sequence whose tracks were cut and spread", () => {
    on.sliceOnly("the fixture is the case: two tracks, each many clips with spacers", () => {
      expect(old.tracks).toHaveLength(2);
      for (const t of old.tracks) {
        const taus = t.scene.timeline.superTau.taus;
        expect(taus.length).toBeGreaterThan(5);
        expect(taus.some((x) => !x.audioSegment?.mediaRefId)).toBe(true); // a spacer
      }
    });

    on.sliceOnly("one track per recording, in the old track order, each one whole-file clip from 0 at speed 1", () => {
      const seq = result.sequence;
      const order = old.mediaRef.audio!.trackSceneIds!.map((id) => old.tracks.find((t) => t.scene.id === id)!.mediaRef.id);
      expect(seq.tracks.map((t) => t.mediaRef.id)).toEqual(order);
      expect(seq.mediaRef.audio!.trackSceneIds).toEqual(seq.tracks.map((t) => t.scene.id));
      for (const t of seq.tracks) {
        const taus = t.scene.timeline.superTau.taus;
        expect(taus).toHaveLength(1);
        const seg = taus[0].audioSegment!;
        expect(seg).toMatchObject({ mediaRefId: t.mediaRef.id, offset: 0, duration: t.mediaRef.audio!.duration, speed: 1, gain: 1 });
        expect(taus[0].isBlocked).toBe(false);
        expect(t.scene.isMuted).toBe(false);
        expect(t.scene.effects).toEqual([]);
        // the same recording, so the same speaker and the same (shared) words
        const was = old.tracks.find((o) => o.mediaRef.id === t.mediaRef.id)!;
        expect(t.mediaRef).toBe(result.project.doc.mediaLibrary.mediaRefs.find((r) => r.id === was.mediaRef.id));
        expect(t.alignment).toEqual(was.alignment);
        expect(t.scene.name).toBe(was.scene.name);
      }
      expect(seq.mediaRef.audio!.duration).toBe(Math.max(...seq.tracks.map((t) => t.mediaRef.audio!.duration)));
    });

    it("the sequence text is the current roll-up of the fresh tracks", () => {
      const seq = result.sequence;
      const stored = seq.transcript.timeline.superTau.taus[0].text.string;
      expect(stored).toBe(result.text);
      expect(stored).toBe(renderFormattedWords(rollUpTracks(rollupTracksOf(seq))));
      expect(seq.wordsAreDerived).toBe(false);
      expect(seq.formattedWords.length).toBeGreaterThan(old.formattedWords.length * 0.9);
      // the return gate's own comparison: words and separators
      const cmp = compareWithRollup(result.project).find((c) => c.sequence === NAME)!;
      expect(cmp).toMatchObject({ equal: true, stretches: 0, separators: 0 });
    });

    it("alignmentSource is Descript's native schema over the new tracks", () => {
      const src = result.sequence.mediaRef.voiceover!.metadata!.alignmentSource as { offset: number; duration: number; sceneId: string; tauId: string }[];
      expect(src.length).toBeGreaterThan(0);
      const tauOf = new Map(result.sequence.tracks.map((t) => [t.scene.id, t.scene.timeline.superTau.taus[0].id]));
      for (const e of src) expect(tauOf.get(e.sceneId)).toBe(e.tauId);
      expect(runRule(seqAlignmentSourceSchemaRule, result.project.doc)).toEqual([]);
    });

    on.sliceOnly("the speaker-change breaks on the new tracks went, and the stored text did not need them", () => {
      expect(Object.values(result.strippedBreaks).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
      const noStrip = addSequence(before, { ...plan.spec, mintId: counter(2) });
      expect(noStrip.text).toBe(result.text);
    });

    on.sliceOnly("a passthrough composition named after it, the ref in Sequences, the transcript in the root media folder", () => {
      const rc = result.project.compositions.find((c) => c.composition.name === NAME)!;
      expect(rc).toBeDefined();
      const audio = rc.taus.filter((t) => t.audioSegment?.mediaRefId);
      expect(audio).toHaveLength(1);
      expect(audio[0].audioSegment).toMatchObject({ mediaRefId: result.sequence.mediaRef.id, offset: 0, duration: result.sequence.mediaRef.audio!.duration });
      const doc = result.project.doc as unknown as { rootMediaFileFolder: { items: { id: string; items?: { id: string }[] }[] }; rootMediaFolder: { items: string[] } };
      const seqFolder = doc.rootMediaFileFolder.items.find((i) => i.id === "sequences")!;
      expect(seqFolder.items!.map((i) => i.id)).toContain(result.sequence.mediaRef.id);
      expect(doc.rootMediaFolder.items).toContain(result.sequence.transcript.id);
    });

    it("everything already in the project is deep-equal before and after", () => {
      const a = result.project.doc, b = before.doc;
      expect(changedObjects(existingObjects(b), a)).toEqual([]);
      for (const s of b.sequenceScenes ?? []) expect(a.sequenceScenes!.find((x) => x.id === s.id)).toEqual(s);
      for (const c of b.compositions) expect(a.compositions.find((x) => x.id === c.id)).toEqual(c);
      for (const r of b.mediaLibrary.mediaRefs) expect(a.mediaLibrary.mediaRefs.find((x) => x.id === r.id)).toEqual(r);
      for (const t of b.transcripts ?? []) expect(a.transcripts!.find((x) => x.id === t.id)).toEqual(t);
      // the old sequence, as resolved: same tracks, same words
      const now = result.project.sequences.find((s) => s.mediaRef.id === old.mediaRef.id)!;
      expect(now.tracks.map((t) => t.scene)).toEqual(old.tracks.map((t) => t.scene));
      expect(now.formattedWords).toEqual(old.formattedWords);
      expect(result.normalized).toEqual([]);
    });

    it("the save gate is clean and no lint finds anything new", () => {
      expect(lintForSave(result.project.doc, before.doc)).toEqual([]);
      const was = new Set(validateDocumentDeep(before.doc).errors);
      expect(validateDocumentDeep(result.project.doc).errors.filter((e) => !was.has(e))).toEqual([]);
      const lb = runLint(before.doc), la = runLint(result.project.doc);
      const fresh: string[] = [];
      for (const [rule, issues] of la.issuesByRule) {
        const had = new Set((lb.issuesByRule.get(rule) ?? []).map((i) => i.message));
        for (const i of issues) if (!had.has(i.message)) fresh.push(`${rule}: ${i.message}`);
      }
      expect(fresh).toEqual([]);
    });

    on.sliceOnly("the sequence edits are deterministic: the same ids give the same document", () => {
      const a = result;
      const b = addSequence(before, { ...plan.spec, mintId: counter(1) }, { stripSpeakerChangeBreaks: true });
      const part = (d: DescriptDocument) => JSON.stringify([d.sequenceScenes, d.mediaLibrary, d.transcripts, (d as { rootMediaFileFolder?: unknown }).rootMediaFileFolder]);
      expect(part(a.project.doc)).toBe(part(b.project.doc));
      // the edit list alone (addComposition aside, a one-shot build with its own ids) replays to it
      const seqOnly = a.edits.filter((e) => e.type !== "addComposition");
      expect(part(applyEdits(before, seqOnly).doc)).toBe(part(a.project.doc));
    });

    on.sliceOnly("the addSequence edit refuses ids that are already taken", () => {
      const edit = newSequenceEdit(result.project, { ...plan.spec, mintId: counter(1) });
      expect(() => applyEdits(result.project, [edit])).toThrow(/already exists/);
    });
  });

  describe("add-sequence refusals", () => {
    on.sliceOnly("a name a sequence already has (case ignored)", () => {
      expect(() => planAddSequenceFrom(before, { name: sequenceLabel(old).toUpperCase(), from: sequenceLabel(old) })).toThrow(/a sequence is already called/);
      expect(() => planAddSequenceFrom(result.project, { name: NAME, from: sequenceLabel(old) })).toThrow(/a sequence is already called/);
    });

    on.sliceOnly("a name a composition already has", () => {
      const comp = before.compositions[0].composition.name!;
      expect(() => planAddSequenceFrom(before, { name: comp, from: sequenceLabel(old) })).toThrow(/a composition is already called/);
    });

    on.sliceOnly("a --from that names no sequence", () => {
      expect(() => planAddSequenceFrom(before, { name: "x", from: "no such sequence here" })).toThrow(/names no sequence/);
    });

    on.sliceOnly("a --from that names several", () => {
      const label = sequenceLabel(old);
      const two = addSequence(before, { ...planAddSequenceFrom(before, { name: `copy ${label}`, from: label }).spec, mintId: counter(4) }).project;
      // exact wins over contains
      expect(sequenceLabel(planAddSequenceFrom(two, { name: "x", from: label }).from)).toBe(label);
      // contained in both, exact for neither
      expect(() => planAddSequenceFrom(two, { name: "x", from: label.slice(1) })).toThrow(/matches 2 sequences/);
      // two exactly so named
      const dup = applyEdits(two, []);
      const t = dup.sequences.find((s) => sequenceLabel(s) === `copy ${label}`)!;
      (t.mediaRef as { displayName?: string }).displayName = label;
      t.transcript.name = label;
      expect(() => planAddSequenceFrom(resolveProject(dup.doc), { name: "x", from: label })).toThrow(/names 2 sequences/);
    });
  });
});

describe("create's half: a sequence over freshly registered recordings", () => {
  it("rolls up under the current rule, with a native alignmentSource, and changes nothing else", async () => {
    // The 120 fixture with its sequence taken out: what `create` has after its uploads and
    // transcription (raw refs with words, their own transcripts), before step 9.
    const full = await backupDoc("120/120-sequence.debackup");
    const seqRef = full.mediaLibrary.mediaRefs.find((r) => r.audio?.trackSceneIds)!;
    const ct = full.transcripts!.find((t) => t.transcriptVoiceoverRefId === seqRef.id)!;
    const refIds = full.sequenceScenes!.map((s) => s.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId)!.audioSegment!.mediaRefId!);
    const doc = JSON.parse(JSON.stringify(full)) as DescriptDocument;
    const folders = doc as unknown as { rootMediaFolder: { items: string[] }; rootMediaFileFolder: { items: { id: string }[] } };
    doc.sequenceScenes = [];
    doc.mediaLibrary.mediaRefs = doc.mediaLibrary.mediaRefs.filter((r) => r.id !== seqRef.id);
    doc.transcripts = doc.transcripts!.filter((t) => t.id !== ct.id);
    folders.rootMediaFolder.items = folders.rootMediaFolder.items.filter((i) => i !== ct.id);
    folders.rootMediaFileFolder.items = folders.rootMediaFileFolder.items.filter((i) => i.id !== "sequences");
    doc.compositions = [];
    const base = applyEdits(resolveProject(doc), []);

    const tracks = refIds.map((id, i) => {
      const ref = base.doc.mediaLibrary.mediaRefs.find((r) => r.id === id)!;
      const own = base.doc.transcripts!.find((t) => t.transcriptVoiceoverRefId === id)!;
      return { mediaRefId: id, name: `track ${i + 1}`, text: sourceTranscriptText(own.timeline.superTau.taus[0].text.string, asRawWords(ref.voiceover!.metadata!.alignment!)).text };
    });
    const r = addSequence(base, { name: "fresh", tracks, mintId: counter(5) });
    expect(r.sequence.tracks).toHaveLength(2);
    expect(r.text).toBe(renderFormattedWords(rollUpTracks(rollupTracksOf(r.sequence))));
    expect(runRule(seqAlignmentSourceSchemaRule, r.project.doc)).toEqual([]);
    expect(lintForSave(r.project.doc, base.doc)).toEqual([]);
    expect(changedObjects(existingObjects(base.doc), r.project.doc)).toEqual([]);
    const folder = (r.project.doc as unknown as { rootMediaFileFolder: { items: { id: string; items?: { id: string }[] }[] } }).rootMediaFileFolder.items[0];
    expect(folder).toMatchObject({ id: "sequences", items: [{ id: r.sequence.mediaRef.id }] });
    expect(r.project.compositions.map((c) => c.composition.name)).toEqual(["fresh"]);
  });
});
