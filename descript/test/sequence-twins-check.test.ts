/**
 * sequence-twins-check.test.ts — over sequence twins (lib/sequence-twins.ts): the composition
 * the FST editor opens says which twin it works in, and `descript check` compares the sequence
 * data.toml names, the one `descript sync` dumps.
 *
 * The fixture: ui-edit with a twin (test/ui-edit-twins.ts), a fresh sequence over the same two
 * recordings and a composition that plays it. Offline; no audio read.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EPISODES } from "./ui-edit-slice.js";
import { withTwin, TWIN } from "./ui-edit-twins.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { compositionScope } from "../lib/sequence-twins.js";
import { namedSequence, sequenceTranscriptDrift } from "../lib/episode/sequence-check.js";
import { sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { compareWithRollup } from "../lib/episode/return-gate.js";
import { allRules, runLint } from "../lib/lint/index.js";
import type { DescriptDocument } from "../lib/types.js";
import { sequenceOf } from "../lib/lint/subject.js";

const COMP = "ui-edit-fixture";
describe.each(EPISODES)("on %s", (_, on) => {
  let plain: DescriptDocument;
  let doc: DescriptDocument;
  let oldRef: string;
  let newRef: string;
  let oldLabel: string;
  let dir: string;
  let transcript: string; // the twin's text, as sync dumps it

  beforeAll(() => {
    plain = on.freshDoc();
    doc = withTwin(plain);
    const p = resolveProject(structuredClone(doc));
    const fresh = p.sequences.find((s) => sequenceLabel(s) === TWIN)!;
    const old = p.sequences.find((s) => s !== fresh)!;
    oldRef = old.mediaRef.id;
    newRef = fresh.mediaRef.id;
    oldLabel = sequenceLabel(old);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "twins-check-"));
    transcript = path.join(dir, "transcript.md");
    fs.writeFileSync(transcript, sequenceMarkdown(doc, TWIN, {}));
  }, 60_000); // builds the twin document: seconds alone, longer when the full suite shares the machine
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe("compositionScope: the twin a composition plays", () => {
    on.sliceOnly("each composition names its own sequence", () => {
      expect(compositionScope(doc, COMP)).toEqual({ scope: { sequenceRefIds: [oldRef] } });
      expect(compositionScope(doc, `${COMP}-orig`)).toEqual({ scope: { sequenceRefIds: [oldRef] } });
      expect(compositionScope(doc, TWIN)).toEqual({ scope: { sequenceRefIds: [newRef] } });
    });

    on.sliceOnly("no twins: no scope, no problem", () => {
      expect(compositionScope(plain, COMP)).toEqual({});
    });

    on.sliceOnly("a composition playing both twins, or neither, can't tell", () => {
      const d = structuredClone(doc);
      const a = d.compositions.find((c) => c.name === COMP)!;
      const b = d.compositions.find((c) => c.name === TWIN)!;
      d.compositions.push({ ...structuredClone(a), id: "both", name: "both", timeline: { ...structuredClone(a.timeline), superTau: { ...a.timeline.superTau, taus: [...a.timeline.superTau.taus, ...b.timeline.superTau.taus] } } });
      d.compositions.push({ ...structuredClone(a), id: "none", name: "none", timeline: { ...structuredClone(a.timeline), superTau: { ...a.timeline.superTau, taus: [] } } });
      const both = compositionScope(d, "both");
      expect(both.scope).toBeUndefined();
      expect(both.problem).toMatch(/plays 2 sequences over the same recordings/);
      const none = compositionScope(d, "none");
      expect(none.scope).toBeUndefined();
      expect(none.problem).toContain(`"${TWIN}"`);
      expect(none.problem).toContain(`"${oldLabel}"`);
    });
  });

  describe("check's sequence = transcript, over twins", () => {
    it("the transcript of the second twin matches the second twin, as sync says", () => {
      expect(fs.readFileSync(transcript, "utf8")).toBe(sequenceMarkdown(doc, TWIN, {})); // sync: in step
      const r = sequenceTranscriptDrift(doc, TWIN, transcript);
      expect(r.label).toBe(TWIN);
      expect(r.notRun).toBeUndefined(); // its own transcript is there; its twin's is not its business
      expect(r.issues).toEqual([]);
    });

    on.sliceOnly("the first twin, against the same file, differs: the comparison is of the named sequence", () => {
      expect(sequenceTranscriptDrift(doc, oldLabel, transcript).issues.length).toBeGreaterThan(0);
    });

    on.sliceOnly("the trap it avoids: a file registered for both labels made the first twin's rows count", () => {
      const rule = allRules.filter((r) => r.name === "seq-transcript-drift");
      const all = runLint(doc, rule, { transcripts: { [TWIN]: transcript, [oldLabel]: transcript } }).issuesByRule.get("seq-transcript-drift") ?? [];
      expect(all.some((i) => sequenceOf(i.subject) === oldRef)).toBe(true);
    });

    on.sliceOnly("no name over twins refuses, listing both; no twins takes the multi-track sequence", () => {
      expect(() => namedSequence(resolveProject(structuredClone(doc)))).toThrow(/sequences over the same recordings/);
      const p = resolveProject(structuredClone(plain));
      const n = namedSequence(p);
      expect(n.scope).toBeUndefined();
      expect(n.label).toBe(sequenceLabel(p.sequences[0]));
    });

    on.sliceOnly("the return gate compares the named sequence only", () => {
      const { scope } = namedSequence(resolveProject(structuredClone(doc)), TWIN);
      expect(scope).toEqual({ sequenceRefIds: [newRef] });
      expect(compareWithRollup(resolveProject(structuredClone(doc), { scope })).map((c) => c.sequence)).toEqual([TWIN]);
      expect(compareWithRollup(resolveProject(structuredClone(doc))).map((c) => c.sequence).sort()).toEqual([oldLabel, TWIN].sort());
    });
  });
});
