/**
 * lint-reuse-small.test.ts — a relint that reuses (lib/lint/reuse.ts) shows the rows of a full relint
 * after each of a few edits to a twenty-second document. The same claim on a whole episode, over a
 * long run of random edits, is test/lint-reuse.test.ts (the exactness tier).
 */
import { describe, expect, it } from "vitest";
import { CUT, FIXTURES, HOST, GUEST, SEQ, volume, type FixtureName } from "./edit-table-fixtures.js";
import { energy, envelopes } from "./lint-energy.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";
import { resolveProject, storeWords } from "../lib/doc-helpers.js";
import { buildFstEdits, buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { issuesOf, LintReuse, liveRules, runLint, type LintResult } from "../lib/lint/index.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { asTrack } from "../lib/clock-types.js";
import { asTrackRefId, trackById } from "../lib/id-types.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

const LABELS = "/no/labels/here";
const combined = (doc: DescriptDocument) => doc.mediaLibrary.mediaRefs.find((r) => r.id === SEQ)!.voiceover!.metadata!;
const changed = (p: ResolvedProject, change: (doc: DescriptDocument) => void): ResolvedProject => {
  const doc = structuredClone(p.doc);
  change(doc);
  return resolveProject(doc, p.scope ? { scope: p.scope } : undefined);
};
const redact = (ref: string, s0: number, s1: number) => (p: ResolvedProject) =>
  applyEdits(p, buildTrackRedactBatchEdits(p, [{ track: trackById(asTrackRefId(ref)), s0: asTrack(s0), s1: asTrack(s1) }]).edits, { share: true });

/** What is done to the document, in order; each step starts from the one before. */
const STEPS: [string, (p: ResolvedProject) => ResolvedProject][] = [
  ["load", (p) => p],
  ["trim a composition clip", (p) => applyEdits(p, buildFstEdits(p, { op: "trim", comp: CUT, tauId: "cut-1", edge: "end", toSrcTime: 4 } as never), { share: true })],
  ["silence a word of the host's", redact(HOST, 1.2, 1.8)],
  ["silence a word of the guest's", redact(GUEST, 16.2, 16.8)],
  ["the sequence loses words", (p) => changed(p, (doc) => storeWords(combined(doc), { alignment: combined(doc).alignment!.filter((w) => w.startTime < 10 || w.startTime > 13) }))],
  ["trim another clip", (p) => applyEdits(p, buildFstEdits(p, { op: "trim", comp: CUT, tauId: "cut-2", edge: "start", toSrcTime: 6 } as never), { share: true })],
  ["the sequence gains a word no track plays", (p) => changed(p, (doc) => void (combined(doc).alignment![0].word = "zulu"))],
  ["an effect on a track and one in a composition share an id", (p) => changed(p, (doc) => {
    doc.sequenceScenes![0].timeline.superTau.taus[0].audioSegment!.effects = [volume("shared")];
    doc.compositions[0].timeline.superTau.taus[2].audioSegment!.effects = [volume("shared")];
  })],
  ["trim beside them", (p) => applyEdits(p, buildFstEdits(p, { op: "trim", comp: CUT, tauId: "cut-4", edge: "end", toSrcTime: 19 } as never), { share: true })],
  ["one clip's id is used twice", (p) => changed(p, (doc) => void (doc.compositions[0].timeline.superTau.taus[1].id = "cut-1"))],
];

const readNoComposition = liveRules.filter((r) => r.docReads === "sequences").length;
const rows = (r: LintResult) => Object.fromEntries([...r.issuesByRule].filter(([, xs]) => xs.length > 0));

describe("a reusing relint on a small document", () => {
  it.each(["plain", "pinned", "trackRef", "cards", "twins"] as FixtureName[])("%s: the full relint's rows after every edit", (fixture) => {
    let project = resolveProject(FIXTURES[fixture](), fixture === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined);
    const env = envelopes(project, mulberry32(7));
    const reuse = new LintReuse();
    const seen = new Set<string>(), kinds = new Set<string>();
    for (const [name, step] of STEPS) {
      project = step(project);
      const supplied = { ...energy(project, env), labelsDir: LABELS, ...(project.scope ? { scope: project.scope } : {}) };
      const full = runLint(project.doc, liveRules, supplied);
      const again = runLint(project.doc, liveRules, { ...supplied, project }, { reuse }); // as the editor asks
      expect(rows(again), name).toEqual(rows(full));
      // the first edit after a load too, which clears the app's `validity`: no composition edit
      // makes a rule that reads none run again
      if (name.startsWith("trim")) expect(again.reuse!.rules, name).toBeGreaterThanOrEqual(readNoComposition);
      for (const r of Object.keys(rows(full))) seen.add(r);
      for (const i of issuesOf([...full.issuesByRule.values()].flat(), "doc-duplicate-id")) kinds.add(i.data.category);
    }
    expect([...seen]).toEqual(expect.arrayContaining(["seq-stored-vs-rebuilt", "doc-duplicate-id"]));
    expect([...kinds].sort()).toEqual(expect.arrayContaining(["effect", "tau"]));
  });
});
