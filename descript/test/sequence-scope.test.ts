/**
 * sequence-scope.test.ts — the track-level tools over sequence twins (lib/sequence-twins.ts,
 * lib/sequence-scope.ts).
 *
 * The case: `descript add-sequence` on the ui-edit fixture, so the project holds the old, cut and
 * spread sequence and a fresh one over the same two recordings (same track names, same speakers,
 * same raw refs). Scoped to either sequence, a tool must behave exactly as it does on a project
 * that only ever had that sequence, and leave the other one as it was:
 *
 *   NEW  scoped to the fresh sequence  ≡  the twin project with the old sequence taken out
 *   OLD  scoped to the old sequence    ≡  the fixture before add-sequence
 *
 * "Exactly" is rows and edits equal with minted ids numbered by first appearance. Without a
 * scope, a twin project is refused with both sequences' names. On the slice of the fixture, and in the
 * exact tier what compares two whole projects on the whole episode too. The audio-reading checks need the
 * fixture's audio (DVC) and skip without it.
 */

import { describe, it, expect, beforeAll, vi } from "vitest";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EPISODES } from "./ui-edit-slice.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { addSequence, planAddSequenceFrom } from "../lib/add-sequence.js";
import { twinGroups } from "../lib/sequence-twins.js";
import { resolveSequenceScope, scopedProject, withinSequence } from "../lib/sequence-scope.js";
import { sceneClocks } from "../lib/audio/track-clock.js";
import { resolveTrackEnergyAsync, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { planSpreadCrosstalk, computeSpreadCrosstalk } from "../lib/spread-crosstalk-edits.js";
import { computeRedactBleedEdits } from "../lib/redact-bleeds-edits.js";
import { computeContinuerEdits } from "../lib/remove-continuers-edits.js";
import { runLint } from "../lib/lint/index.js";
import { tauCrosstalkRule } from "../lib/lint/rules/tau-crosstalk.js";
import { compareWithRollup } from "../lib/episode/return-gate.js";
import { pickSequence } from "../lib/episode/sequence-markdown.js";
import { computeAdoptRollupEdits } from "../lib/sequence-breaks.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence } from "../lib/types.js";

const FIX = path.join(__dirname, "fixtures", "ui-edit");
const AUDIO = path.join(FIX, "audio");
const fetcher = async (guid: string) => {
  for (const ext of ["flac", "wav"]) if (existsSync(path.join(AUDIO, `${guid}.${ext}`))) return path.join(AUDIO, `${guid}.${ext}`);
  throw new Error(`no audio for ${guid}`);
};

const NAME = "fresh roll";
const counter = () => {
  let n = 0;
  return () => `00000000-0000-4000-8001-${String(++n).padStart(12, "0")}`;
};

/** A value as JSON with every uuid numbered by first appearance: the same structure up to ids. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
const canon = (v: unknown): string => {
  const m = new Map<string, number>();
  const json = JSON.stringify(v, (_k, x: unknown) => (x instanceof Map ? [...x.entries()] : x instanceof Float64Array ? Array.from(x) : x));
  return json.replace(UUID, (u) => `uuid#${m.get(u) ?? (m.set(u, m.size), m.size - 1)}`);
};

/** Minted ids (uuid() in the apply path) from a counter, restarted for each run compared. */
let minted = 0;
vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8999-${String(++minted).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`);
const fresh = () => {
  minted = 0;
};

/** The document with one sequence taken out: its combined ref, transcript, track scenes, folder
 *  entries and the compositions that play it — the project as if it never had it. */
function withoutSequence(doc: DescriptDocument, seq: ResolvedSequence): DescriptDocument {
  const d = structuredClone(doc);
  const ref = seq.mediaRef.id;
  const scenes = new Set(seq.tracks.map((t) => t.scene.id));
  d.mediaLibrary.mediaRefs = d.mediaLibrary.mediaRefs.filter((r) => r.id !== ref);
  d.sequenceScenes = (d.sequenceScenes ?? []).filter((s) => !scenes.has(s.id));
  d.transcripts = (d.transcripts ?? []).filter((t) => t.id !== seq.transcript.id);
  d.compositions = d.compositions.filter((c) => !c.timeline.superTau.taus.some((t) => t.audioSegment?.mediaRefId === ref));
  const folders = d as unknown as { rootMediaFolder: { items: string[] }; rootMediaFileFolder: { items: { id: string; items?: { id: string }[] }[] } };
  folders.rootMediaFolder.items = folders.rootMediaFolder.items.filter((i) => i !== seq.transcript.id);
  for (const f of folders.rootMediaFileFolder.items) if (f.items) f.items = f.items.filter((i) => i.id !== ref);
  return d;
}

/** Everything of one sequence in a document, by id: its combined ref, transcript, track scenes,
 *  and the compositions that play it. */
function sequenceObjects(doc: DescriptDocument, seq: ResolvedSequence): unknown {
  const ref = seq.mediaRef.id;
  const scenes = new Set(seq.tracks.map((t) => t.scene.id));
  return {
    ref: doc.mediaLibrary.mediaRefs.find((r) => r.id === ref),
    transcript: doc.transcripts?.find((t) => t.id === seq.transcript.id),
    scenes: doc.sequenceScenes?.filter((s) => scenes.has(s.id)),
    comps: doc.compositions.filter((c) => c.timeline.superTau.taus.some((t) => t.audioSegment?.mediaRefId === ref)),
  };
}

describe.each(EPISODES)("over %s", (_, on) => {
  let before: ResolvedProject; // the fixture: the old sequence only
  let twin: ResolvedProject; // old + fresh, over the same recordings
  let oldSeq: ResolvedSequence;
  let newSeq: ResolvedSequence;
  let newOnly: ResolvedProject; // the twin project with the old sequence taken out
  let inNew: ResolvedProject; // the twin project scoped to the fresh sequence
  let inOld: ResolvedProject; // … scoped to the old one

  beforeAll(() => {
    before = applyEdits(on.edit(), []);
    oldSeq = before.sequences[0];
    const plan = planAddSequenceFrom(before, { name: NAME, from: sequenceLabel(oldSeq) });
    twin = addSequence(before, { ...plan.spec, mintId: counter() }, { stripSpeakerChangeBreaks: true }).project;
    newSeq = twin.sequences.find((s) => sequenceLabel(s) === NAME)!;
    oldSeq = twin.sequences.find((s) => s.mediaRef.id === oldSeq.mediaRef.id)!;
    newOnly = resolveProject(withoutSequence(twin.doc, oldSeq));
    inNew = scopedProject(twin, resolveSequenceScope(twin, { sequence: NAME }));
    inOld = scopedProject(twin, resolveSequenceScope(twin, { sequence: sequenceLabel(oldSeq) }));
  });

  describe("twins and the scope", () => {
    on.sliceOnly("the two sequences are twins: same names, same raw refs", () => {
      expect(twinGroups(twin.doc)).toEqual([[oldSeq.mediaRef.id, newSeq.mediaRef.id]]);
      expect(twinGroups(before.doc)).toEqual([]);
      expect(newSeq.tracks.map((t) => t.scene.name).sort()).toEqual(oldSeq.tracks.map((t) => t.scene.name).sort());
    });

    it("a scoped project is the project without the twin: tracks, sequences, compositions, words", () => {
      for (const [scoped, only] of [
        [inNew, newOnly],
        [inOld, before],
      ] as const) {
        expect(scoped.doc).toBe(twin.doc); // the whole document: edits apply to it
        expect(scoped.sequences.map((s) => s.mediaRef.id)).toEqual(only.sequences.map((s) => s.mediaRef.id));
        expect(scoped.tracks.map((t) => t.scene.id)).toEqual(only.tracks.map((t) => t.scene.id));
        expect(scoped.compositions.map((c) => c.composition.id)).toEqual(only.compositions.map((c) => c.composition.id));
        expect(canon(scoped.tracks.map((t) => t.formattedWords))).toBe(canon(only.tracks.map((t) => t.formattedWords)));
        expect(canon(scoped.sequences.map((s) => s.formattedWords))).toBe(canon(only.sequences.map((s) => s.formattedWords)));
        expect(canon(scoped.compositions.map((c) => c.formattedWords))).toBe(canon(only.compositions.map((c) => c.formattedWords)));
        expect([...scoped.sequenceWordsById.keys()].sort()).toEqual([...only.sequenceWordsById.keys()].sort());
        expect(scoped.standaloneMedia.map((r) => r.id)).toEqual(only.standaloneMedia.map((r) => r.id));
      }
    });

    on.sliceOnly("applyEdits keeps the scope on what it returns", () => {
      const after = applyEdits(inNew, []);
      expect(after.scope).toEqual(inNew.scope);
      expect(after.tracks.map((t) => t.scene.id)).toEqual(inNew.tracks.map((t) => t.scene.id));
      expect(applyEdits(twin, []).scope).toBeUndefined();
    });

    on.sliceOnly("a project with no twins gets no scope and resolves exactly as before", () => {
      expect(resolveSequenceScope(before, {})).toBeUndefined();
      expect(resolveSequenceScope(before, { sequence: "anything at all" })).toBeUndefined();
      const scoped = resolveProject(before.doc, { scope: { sequenceRefIds: [oldSeq.mediaRef.id] } });
      const { scope, ...rest } = scoped;
      expect(scope).toBeDefined();
      expect(canon(rest)).toBe(canon(resolveProject(before.doc)));
    });

    it("the track clocks: each scope's are the clocks of a project with only that sequence; unscoped twins refuse", () => {
      expect(canon(sceneClocks(inNew))).toBe(canon(sceneClocks(newOnly)));
      expect(canon(sceneClocks(inOld))).toBe(canon(sceneClocks(before)));
      expect(canon(sceneClocks(inNew))).not.toBe(canon(sceneClocks(inOld)));
      expect(() => sceneClocks(twin)).toThrow(/two sequences over the same recordings/);
    });
  });

  describe("which sequence, from the flags", () => {
    const names = () => [sequenceLabel(oldSeq), NAME];

    on.sliceOnly("no --sequence and no composition: refused, naming both", () => {
      const err = (() => {
        try {
          resolveSequenceScope(twin, {});
        } catch (e) {
          return (e as Error).message;
        }
        return "";
      })();
      expect(err).toMatch(/same recordings/);
      for (const n of names()) expect(err).toContain(`"${n}"`);
    });

    on.sliceOnly("from the composition the command edits", () => {
      expect(resolveSequenceScope(twin, { composition: NAME })).toEqual({ sequenceRefIds: [newSeq.mediaRef.id] });
      expect(resolveSequenceScope(twin, { composition: "ui-edit-fixture" })).toEqual({ sequenceRefIds: [oldSeq.mediaRef.id] });
      expect(resolveSequenceScope(twin, { sequence: NAME, composition: NAME })).toEqual({ sequenceRefIds: [newSeq.mediaRef.id] });
    });

    on.sliceOnly("refused: a composition of the other twin, a name that matches nothing", () => {
      expect(() => resolveSequenceScope(twin, { sequence: NAME, composition: "ui-edit-fixture" })).toThrow(/same recordings/);
      expect(() => resolveSequenceScope(twin, { sequence: "no such sequence" })).toThrow(/names no sequence/);
      expect(() => resolveSequenceScope(twin, { composition: "no such composition" })).toThrow(/not found/);
      // with --sequence saying which twin, and in a project without twins, the name used to be passed over
      expect(() => resolveSequenceScope(twin, { sequence: NAME, composition: "no such composition" })).toThrow(/not found/);
      expect(() => resolveSequenceScope(before, { composition: "no such composition" })).toThrow(/not found/);
    });

    on.sliceOnly("the default sequence of dump/sync/pull refuses over twins; a name picks", () => {
      expect(() => pickSequence(twin)).toThrow(/same recordings/);
      expect(pickSequence(twin, NAME).mediaRef.id).toBe(newSeq.mediaRef.id);
      expect(pickSequence(before).mediaRef.id).toBe(oldSeq.mediaRef.id);
    });
  });

  describe("the sequence-text tools, per sequence", () => {
    it("the return gate compares each twin on its own, as a project with only it", () => {
      const cmp = compareWithRollup(twin);
      expect(cmp.map((c) => c.sequence).sort()).toEqual([sequenceLabel(oldSeq), NAME].sort());
      expect(cmp.find((c) => c.sequence === NAME)).toEqual(compareWithRollup(newOnly)[0]);
      expect(cmp.find((c) => c.sequence !== NAME)).toEqual(compareWithRollup(before)[0]);
    });

    on.sliceOnly("adopt-rollup scoped to the old sequence: the edits a project with only it makes", () => {
      const within = withinSequence(twin, oldSeq.mediaRef.id);
      expect(canon(computeAdoptRollupEdits(inOld, {}))).toBe(canon(computeAdoptRollupEdits(before, {})));
      expect(canon(computeAdoptRollupEdits(within, {}))).toBe(canon(computeAdoptRollupEdits(before, {})));
    });
  });

  describe.skipIf(!existsSync(AUDIO))("the track-level ops, scoped (fixture audio) [needs the fixture audio]", () => {
    let energy: (p: ResolvedProject) => Promise<TrackEnergy[]>;
    beforeAll(() => {
      process.env.STUDIO_AUDIO_CACHE ??= path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
      energy = (p) => resolveTrackEnergyAsync(p, { fetcher });
    });

    const seqIds = (p: ResolvedProject) => new Set<string>(p.sequences.map((s) => s.mediaRef.id));

    it("crosstalk detection: the rows a project with only that sequence gives", async () => {
      for (const [scoped, only] of [
        [inNew, newOnly],
        [inOld, before],
      ] as const) {
        const a = planSpreadCrosstalk(scoped.doc, await energy(scoped), seqIds(scoped), { scope: scoped.scope });
        const b = planSpreadCrosstalk(only.doc, await energy(only), seqIds(only));
        expect(a.length).toBeGreaterThan(0);
        expect(canon(a)).toBe(canon(b));
      }
    }, 120_000);

    on.sliceOnly("the unscoped crosstalk lint over twins reads each twin's tracks on its own (no peers across them)", async () => {
      const issues = (doc: DescriptDocument, tracks: TrackEnergy[], scope?: ResolvedProject["scope"]) =>
        (runLint(doc, [tauCrosstalkRule], { tracks, ...(scope ? { scope } : {}) }).issuesByRule.get("tau-crosstalk") ?? []).map((i) => canon(i));
      const all = issues(twin.doc, await energy(twin));
      const perTwin = new Set([...issues(twin.doc, await energy(inNew), inNew.scope), ...issues(twin.doc, await energy(inOld), inOld.scope)]);
      expect(all.length).toBeGreaterThan(0);
      expect(new Set(all)).toEqual(perTwin);
    }, 120_000);

    on.sliceOnly("spread-crosstalk: the same spreads, the other twin untouched", async () => {
      for (const [scoped, only, other] of [
        [inNew, newOnly, oldSeq],
        [inOld, before, newSeq],
      ] as const) {
        fresh();
        const a = computeSpreadCrosstalk(scoped, scoped.doc, await energy(scoped));
        fresh();
        const b = computeSpreadCrosstalk(only, only.doc, await energy(only));
        expect(a.applied.length).toBeGreaterThan(0);
        expect(canon(a.rows)).toBe(canon(b.rows));
        expect(canon(a.entries.map(({ id: _id, at: _at, ...e }) => e))).toBe(canon(b.entries.map(({ id: _id, at: _at, ...e }) => e)));
        // what the spreads wrote, on the scoped sequence: as on the project with only it
        const mine = scoped.sequences[0];
        expect(canon(sequenceObjects(a.project.doc, mine))).toBe(canon(sequenceObjects(b.project.doc, mine)));
        // and the other sequence exactly as it was
        expect(sequenceObjects(a.project.doc, other)).toEqual(sequenceObjects(twin.doc, other));
        expect(a.project.scope).toEqual(scoped.scope);
      }
    }, 240_000);

    it("redact-bleeds and remove-continuers: the same edits, the other twin untouched", async () => {
      for (const [scoped, only, other] of [
        [inNew, newOnly, oldSeq],
        [inOld, before, newSeq],
      ] as const) {
        fresh();
        const a = await computeRedactBleedEdits(scoped, { fetchAudio: fetcher });
        fresh();
        const b = await computeRedactBleedEdits(only, { fetchAudio: fetcher });
        expect(canon(a.stats)).toBe(canon(b.stats));
        expect(canon(a.edits)).toBe(canon(b.edits));
        expect(sequenceObjects(a.project.doc, other)).toEqual(sequenceObjects(twin.doc, other));

        const c = await computeContinuerEdits(scoped, fetcher);
        const d = await computeContinuerEdits(only, fetcher);
        expect(c.edits.length).toBeGreaterThan(0);
        expect(canon(c.edits)).toBe(canon(d.edits));
        expect(canon(c.stats)).toBe(canon(d.stats));
        fresh();
        const applied = applyEdits(scoped, c.edits, { share: true });
        expect(sequenceObjects(applied.doc, other)).toEqual(sequenceObjects(twin.doc, other));
      }
    }, 240_000);
  });
});
