/**
 * lint-inputs — what a rule is given (lib/lint/inputs.ts), and what the runner does when a
 * rule's needs cannot be met.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, it, expect } from "vitest";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { allRules, runLint, runRule, isDocOnly, anyRuleReads, LintReuse, type LayerName, type LintSources } from "../lib/lint/index.js";
import { compositionView, lacking, lintInputs, missingFor, notRunText, type Missing } from "../lib/lint/inputs.js";
import { tauCutSoundRule } from "../lib/lint/rules/tau-cut-sound.js";
import { tauFillerRule } from "../lib/lint/rules/tau-filler.js";
import { tauSuspectSliverRule } from "../lib/lint/rules/tau-suspect-sliver.js";
import { tauOverhangRule } from "../lib/lint/rules/tau-overhang.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";
import { sliceRolledUp } from "./ui-edit-slice.js";

const EMPTY = { compositions: [], mediaLibrary: { mediaRefs: [] } } as unknown as DescriptDocument;

describe("lint inputs", () => {
  it("builds each derived layer once and shares it", () => {
    const inp = lintInputs({ doc: EMPTY });
    expect(inp.project).toBe(inp.project);
    expect(inp.clocks).toBe(inp.clocks);
    expect(inp.project.doc).toBe(EMPTY);
  });

  it("a project the caller has already resolved is used only for its own document and scope", () => {
    const project = resolveProject(EMPTY);
    expect(lintInputs({ doc: EMPTY, project }).project).toBe(project);
    expect(lintInputs({ doc: { ...EMPTY }, project }).project).not.toBe(project);
    expect(lintInputs({ doc: EMPTY, project, scope: { sequenceRefIds: [] } }).project).not.toBe(project);
  });

  it("one composition's inputs read the compositions and media refs already worked out for the whole document", () => {
    const comps = ["a", "b"].map((name) => ({ id: name, name }));
    const doc = { ...EMPTY, compositions: comps, mediaLibrary: { mediaRefs: [{ id: "r" }] } } as unknown as DescriptDocument;
    const inp = lintInputs({ doc });
    const one = compositionView(inp, doc.compositions[1]);
    expect(one.comps.map((c) => c.name)).toEqual(["b"]);
    expect(one.comps[0]).toBe(inp.comps[1]);
    expect(one.refById).toBe(inp.refById);
  });

  it("a source layer is missing when not supplied or empty; derived layers never are", () => {
    const lacks = (src: LintSources, needs: LayerName[]) => needs.flatMap((l) => lacking([l], src, lintInputs(src)).map((m) => m.layer));
    // nothing to label, no composition to hold to a draft: nothing missing
    expect(lacks({ doc: EMPTY }, ["tracks", "mix", "project", "clocks", "labels", "drafts", "transcripts", "trimCandidates"])).toEqual(["tracks", "mix"]);
    expect(lacks({ doc: EMPTY, tracks: [], mix: new Map() }, ["tracks", "mix"])).toEqual(["tracks", "mix"]);
  });

  it("the runner reports a rule it could not run, instead of an unexplained empty result", () => {
    const res = runLint(EMPTY, [tauCutSoundRule, tauOverhangRule]);
    expect(res.notRun.get("tau-cut-sound")).toEqual([{ layer: "tracks", all: true, of: [] }]);
    expect(res.issuesByRule.get("tau-cut-sound")).toEqual([]);
    // tau-overhang only WANTS audio: it runs without it
    expect(res.notRun.has("tau-overhang")).toBe(false);
    expect(runRule(tauCutSoundRule, EMPTY)).toEqual([]);
  });

  it("every rule that needs a source layer is not doc-only, and the audio lookups agree", () => {
    for (const r of allRules) {
      const src = (r.needs ?? []).some((l) => l === "tracks" || l === "mix");
      if (src) expect(isDocOnly(r), r.name).toBe(false);
    }
    expect(anyRuleReads("tracks")).toBe(true);
    expect(anyRuleReads("mix", [tauCutSoundRule])).toBe(false);
    expect(anyRuleReads("mix", [tauOverhangRule])).toBe(true);
  });
});

describe("a rule that could not look", () => {
  const p = sliceRolledUp(), LABELS = path.join(__dirname, "fixtures/ui-edit/labels");
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  /** The fixture's labels as `each` gives them back; null leaves that file out. */
  const labelsDir = (each: (file: string, text: string) => string | null): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-labels-"));
    dirs.push(dir);
    for (const f of fs.readdirSync(LABELS).filter((x) => x.includes(".labels.json"))) {
      const text = each(f, f.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(path.join(LABELS, f))).toString() : fs.readFileSync(path.join(LABELS, f), "utf8"));
      if (text !== null) fs.writeFileSync(path.join(dir, f.replace(/\.gz$/, "")), text);
    }
    return dir;
  };
  const tracks = p.tracks.map((t, i) => ({ ...trackMeta(p, t, i)!, rms: new Float64Array(100), hz: 100, threshold: 0.01 }));
  const rules = [tauCutSoundRule, tauFillerRule, tauSuspectSliverRule] as unknown as typeof allRules;
  const run = (dir: string, opts = {}) => runLint(p.doc, rules, { project: p, tracks, labelsDir: dir }, opts);
  const names = tracks.map((t) => t.name);

  it("no labels: the rules that go by them did not run, and one that manages without did", () => {
    const { notRun, total } = run(labelsDir(() => null));
    expect([...notRun.keys()]).toEqual(["tau-cut-sound", "tau-filler"]);
    expect(notRun.get("tau-filler")).toEqual([{ layer: "labels", all: true, of: names.map((name) => ({ name })) }]);
    expect(total).toBe(0);
  });

  it("one track's missing: both looked at the other, and say which they did not", () => {
    const { notRun } = run(labelsDir((f, text) => (f.includes(names[0]) ? null : text)));
    expect(notRun.get("tau-cut-sound")).toEqual([{ layer: "labels", all: false, of: [{ name: names[0] }] }]);
    expect(notRunText("tau-filler", notRun.get("tau-filler")!)).toBe(`partly run: tau-filler: no usable word labels (\`just descript label\` makes them) for ${names[0]}`);
  });

  it("a relint that keeps what it found says it again", () => {
    const reuse = new LintReuse(), dir = labelsDir(() => null);
    const first = run(dir, { reuse });
    expect([...run(dir, { reuse }).notRun]).toEqual([...first.notRun]);
    expect(first.notRun.size).toBe(2);
  });

  it("a track whose audio was not had is told too", () => {
    const { notRun } = runLint(p.doc, rules, { project: p, tracks: tracks.slice(1), labelsDir: LABELS });
    expect(notRun.get("tau-cut-sound")).toEqual([{ layer: "tracks", all: false, of: [{ name: names[0] }] }]);
  });

  it("what is about one name, of what is missing", () => {
    const m: Missing[] = [{ layer: "drafts", all: false, of: [{ name: "a" }, { name: "b" }] }];
    expect(missingFor(m, "b")).toEqual([{ layer: "drafts", all: false, of: [{ name: "b" }] }]);
    expect(missingFor(m, "c")).toEqual([]);
    expect(missingFor(undefined, "c")).toEqual([]);
  });
});
