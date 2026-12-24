/**
 * delete-sequence.test.ts — retiring one of two twin sequences (lib/delete-sequence.ts, the
 * `deleteSequence` edit).
 *
 * The case is the real one: `add-sequence` on the ui-edit fixture makes "fresh roll", a twin of
 * the fixture's cut sequence over the same two recordings; the old sequence's compositions go,
 * then the old sequence. The survivor and its composition must resolve exactly as they did (the
 * twin project scoped to the survivor — words, clocks), lint must find nothing new, and no twins
 * are left. The other direction pins the footprint: deleting the fresh twin after its composition
 * gives back the fixture document as it was before add-sequence.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { EPISODES } from "./ui-edit-slice.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { addSequence, planAddSequenceFrom } from "../lib/add-sequence.js";
import { deleteSequence, findSequenceExact, planDeleteSequence } from "../lib/delete-sequence.js";
import { twinGroups } from "../lib/sequence-twins.js";
import { resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { sceneClocks } from "../lib/audio/track-clock.js";
import { lintForSave } from "../lib/save-gate.js";
import { runLint } from "../lib/lint/index.js";
import { validateDocumentDeep } from "../lib/validate-project-lib.js";
import { diff } from "../lib/transport/fst-differ.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

const NAME = "fresh roll";
const OLD_COMPS = ["ui-edit-fixture", "ui-edit-fixture-orig"];

const counter = () => {
  let n = 0;
  return () => `00000000-0000-4000-8001-${String(++n).padStart(12, "0")}`;
};
const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x instanceof Map ? [...x.entries()] : x instanceof Float64Array ? Array.from(x) : x));
const withoutValidity = (d: DescriptDocument): Partial<DescriptDocument> => {
  const rest: Partial<DescriptDocument> = { ...d };
  delete rest.validity;
  return rest;
};
/** Every lint finding, as a comparable string per rule (rules that need audio are skipped). */
const findings = (doc: DescriptDocument) => {
  const out = new Set<string>();
  for (const [rule, issues] of runLint(doc).issuesByRule) for (const i of issues) out.add(`${rule} ${json(i)}`);
  return out;
};

describe.each(EPISODES)("on %s", (_, on) => {
  let before: ResolvedProject; // the fixture: the old sequence only
  let twin: ResolvedProject; // old + fresh over the same recordings, every composition
  let oldRef: string;
  let newRef: string;

  beforeAll(() => {
    before = applyEdits(on.edit(), []);
    oldRef = before.sequences[0].mediaRef.id;
    const plan = planAddSequenceFrom(before, { name: NAME, from: sequenceLabel(before.sequences[0]) });
    twin = addSequence(before, { ...plan.spec, mintId: counter() }, { stripSpeakerChangeBreaks: true }).project;
    newRef = twin.sequences.find((s) => sequenceLabel(s) === NAME)!.mediaRef.id;
    expect(twinGroups(twin.doc)).toEqual([[oldRef, newRef]]);
  }, 60_000); // add-sequence on the fixture: seconds alone, past the 10 s default under a loaded full suite

  describe("naming the sequence", () => {
    on.sliceOnly("exact names only: a part of a name is refused, listing what contains it", () => {
      expect(findSequenceExact(twin.doc, "ADAM AND DON").refId).toBe(oldRef);
      expect(findSequenceExact(twin.doc, NAME).refId).toBe(newRef);
      expect(findSequenceExact(twin.doc, newRef).refId).toBe(newRef);
      expect(() => findSequenceExact(twin.doc, "adam")).toThrow(/names no sequence.*containing it: "adam and don"/);
      expect(() => findSequenceExact(twin.doc, "no such")).toThrow(/names no sequence\. Sequences: "adam and don".*"fresh roll"/);
    });

    on.sliceOnly("two sequences with one name: refused; the combined ref id picks", () => {
      const doc = structuredClone(twin.doc);
      const r = doc.mediaLibrary.mediaRefs.find((x) => x.id === newRef)! as { displayName?: string };
      r.displayName = "adam and don";
      for (const t of doc.transcripts) if (t.transcriptVoiceoverRefId === newRef) t.name = "adam and don";
      expect(() => findSequenceExact(doc, "adam and don")).toThrow(/names 2 sequences/);
      expect(findSequenceExact(doc, oldRef).refId).toBe(oldRef);
    });
  });

  describe("refusals", () => {
    on.sliceOnly("a sequence compositions still play: the plan lists them and the edit refuses", () => {
      const plan = planDeleteSequence(twin, "adam and don");
      expect(plan.citers.map((c) => [c.kind, c.name]).sort()).toEqual(OLD_COMPS.map((n) => ["composition", n]).sort());
      expect(() => deleteSequence(twin, plan)).toThrow(/still used by composition/);
      expect(planDeleteSequence(twin, NAME).citers.map((c) => c.name)).toEqual([NAME]);
    });

    on.sliceOnly("a pin playing the sequence refuses too", () => {
      const noComp = applyEdits(twin, [{ type: "deleteComposition", compositionName: NAME }]);
      const doc = structuredClone(noComp.doc);
      const scene = structuredClone(doc.compositions[0]) as unknown as { id: string; type: string; name: string; timeline: { superTau: { taus: Array<{ audioSegment?: { mediaRefId: string } }> } } };
      scene.id = "00000000-0000-4000-8002-000000000001";
      scene.type = "pin";
      scene.name = "a layer";
      scene.timeline.superTau.taus = scene.timeline.superTau.taus.slice(0, 1).map((t) => ({ ...t, audioSegment: { ...t.audioSegment!, mediaRefId: newRef } }));
      (doc as { pinScenes?: unknown[] }).pinScenes = [scene];
      const p = resolveProject(doc);
      expect(planDeleteSequence(p, NAME).citers.map((c) => [c.kind, c.name])).toEqual([["pin", "a layer"]]);
    });
  });

  describe("retiring the old twin (the real case)", () => {
    let noOldComps: ResolvedProject;
    let survivorScoped: ResolvedProject;
    let after: ResolvedProject;
    let plan: ReturnType<typeof planDeleteSequence>;

    beforeAll(() => {
      noOldComps = applyEdits(twin, OLD_COMPS.map((compositionName) => ({ type: "deleteComposition" as const, compositionName })));
      survivorScoped = scopedProject(noOldComps, resolveSequenceScope(noOldComps, { sequence: NAME }));
      plan = planDeleteSequence(noOldComps, "adam and don");
      const r = deleteSequence(noOldComps, plan);
      expect(r.changed).toEqual([]);
      expect(r.dangling).toEqual([]);
      expect(r.twinsAfter).toEqual([]);
      after = r.project;
    }, 60_000);

    on.sliceOnly("the plan: the combined ref, its transcript, its two tracks and two folder entries go; the recordings stay", () => {
      const old = twin.sequences.find((s) => s.mediaRef.id === oldRef)!;
      expect(plan.citers).toEqual([]);
      expect(plan.ref.id).toBe(oldRef);
      expect(plan.transcripts.map((t) => t.id)).toEqual([old.transcript.id]);
      expect(plan.scenes.map((s) => s.id).sort()).toEqual(old.tracks.map((t) => t.scene.id).sort());
      expect(plan.folderEntries).toEqual([`rootMediaFileFolder/Sequences: ${oldRef}`, `rootMediaFolder: ${old.transcript.id}`]);
      expect(plan.recordings.map((r) => r.alsoIn)).toEqual([[NAME], [NAME]]);
    });

    it("the document is the old one minus exactly those objects; the recordings are untouched", () => {
      const gone = new Set([plan.ref.id, ...plan.scenes.map((s) => s.id), ...plan.transcripts.map((t) => t.id)]);
      const d = structuredClone(applyEdits(noOldComps, []).doc);
      const folders = d as unknown as { rootMediaFolder: { items: string[] }; rootMediaFileFolder: { items: { id: string; items?: { id: string }[] }[] } };
      d.mediaLibrary.mediaRefs = d.mediaLibrary.mediaRefs.filter((r) => !gone.has(r.id));
      d.sequenceScenes = d.sequenceScenes!.filter((s) => !gone.has(s.id));
      d.transcripts = d.transcripts.filter((t) => !gone.has(t.id));
      folders.rootMediaFolder.items = folders.rootMediaFolder.items.filter((i) => !gone.has(i));
      for (const f of folders.rootMediaFileFolder.items) if (f.items) f.items = f.items.filter((i) => !gone.has(i.id));
      expect(withoutValidity(after.doc)).toEqual(withoutValidity(d));
      for (const r of plan.recordings) {
        expect(after.doc.mediaLibrary.mediaRefs.find((x) => x.id === r.id)).toEqual(twin.doc.mediaLibrary.mediaRefs.find((x) => x.id === r.id));
      }
    });

    it("the survivor resolves exactly as it did: tracks, sequence and composition words, clocks", () => {
      expect(after.scope).toBeUndefined();
      expect(after.sequences.map((s) => s.mediaRef.id)).toEqual([newRef]);
      expect(after.tracks.map((t) => t.scene.id)).toEqual(survivorScoped.tracks.map((t) => t.scene.id));
      expect(after.compositions.map((c) => c.composition.id)).toEqual(survivorScoped.compositions.map((c) => c.composition.id));
      expect(json(after.tracks.map((t) => t.formattedWords))).toBe(json(survivorScoped.tracks.map((t) => t.formattedWords)));
      expect(json(after.sequences.map((s) => s.formattedWords))).toBe(json(survivorScoped.sequences.map((s) => s.formattedWords)));
      expect(json(after.compositions.map((c) => c.formattedWords))).toBe(json(survivorScoped.compositions.map((c) => c.formattedWords)));
      expect(json(after.compositions.map((c) => c.taus))).toBe(json(survivorScoped.compositions.map((c) => c.taus)));
      expect(json(sceneClocks(after))).toBe(json(sceneClocks(survivorScoped)));
      expect(() => sceneClocks(noOldComps)).toThrow(/two sequences over the same recordings/);
    });

    it("the commit (share path, as the command saves): only removals — no surviving object is rewritten", () => {
      const shared = deleteSequence(noOldComps, plan, { share: true }).project;
      expect(withoutValidity(shared.doc)).toEqual(withoutValidity(after.doc));
      const delta = diff(noOldComps.doc, shared.doc) as Record<string, unknown>;
      expect(Object.keys(delta).sort()).toEqual(["mediaLibrary", "rootMediaFileFolder", "rootMediaFolder", "sequenceScenes", "transcripts"]);
      const removals = (arr: unknown) => {
        const ops = Object.entries(arr as Record<string, unknown>).filter(([k]) => k !== "_t");
        expect(ops.every(([k, v]) => k.startsWith("_") && Array.isArray(v) && v[1] === 0 && v[2] === 0)).toBe(true);
        return ops.map(([, v]) => ((v as unknown[])[0] as { id?: string })?.id ?? (v as unknown[])[0]);
      };
      expect(removals((delta.mediaLibrary as { mediaRefs: unknown }).mediaRefs)).toEqual([plan.ref.id]);
      expect(removals(delta.sequenceScenes).sort()).toEqual(plan.scenes.map((x) => x.id).sort());
      expect(removals(delta.transcripts)).toEqual(plan.transcripts.map((t) => t.id));
      expect(removals((delta.rootMediaFolder as { items: unknown }).items)).toEqual(plan.transcripts.map((t) => t.id));
    });

    on.sliceOnly("valid, the save gate passes, and lint finds nothing new", () => {
      expect(validateDocumentDeep(after.doc).errors).toEqual([]);
      expect(lintForSave(after.doc, noOldComps.doc)).toEqual([]);
      const was = findings(noOldComps.doc);
      const now = [...findings(after.doc)].filter((f) => !was.has(f));
      expect(now).toEqual([]);
    });
  });

  on.sliceOnly("retiring the fresh twin after its composition gives back the fixture as it was before add-sequence", () => {
    const noComp = applyEdits(twin, [{ type: "deleteComposition", compositionName: NAME }]);
    const r = deleteSequence(noComp, planDeleteSequence(noComp, NAME));
    expect(r.changed).toEqual([]);
    expect(r.dangling).toEqual([]);
    expect(withoutValidity(r.project.doc)).toEqual(withoutValidity(before.doc));
  });
});
