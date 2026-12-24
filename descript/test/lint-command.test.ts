/** What `descript lint` picks, prints and exits with (cli/lint-project.ts), without running it. */
import { describe, expect, it } from "vitest";
import { describeEdit, fixesWholeProject, lintExit, lintReportLines, narrowTo, selectRules } from "../cli/lint-project.js";
import { allRules, type LintResult, type Rule } from "../lib/lint/index.js";
import { tierEdit } from "./ui-edit-slice.js";

const finding = (severity: "error" | "warn" | "info", more: object = {}) => ({ severity, message: `a ${severity}`, data: {}, subject: { is: "document" }, ...more });
const found = (byRule: Record<string, object[]>, notRun: [string, object[]][] = []) => {
  const all = Object.values(byRule).flat() as { fixable?: boolean }[];
  return { issuesByRule: new Map(Object.entries(byRule)), total: all.length, fixable: all.filter((i) => i.fixable).length, notRun: new Map(notRun) } as unknown as LintResult;
};

describe("selectRules", () => {
  it("every rule without --rule, and none of them named", () => {
    expect(selectRules(allRules, undefined)).toEqual({ rules: allRules, named: new Set() });
  });
  it("the named ones, in the rules' own order, spaces allowed", () => {
    const r = selectRules(allRules, "tau-silence, doc-duplicate-effect-id");
    if ("unknown" in r) throw new Error("refused");
    expect(r.rules).toEqual(allRules.filter((x) => ["tau-silence", "doc-duplicate-effect-id"].includes(x.name)));
    expect(r.typed).toEqual(["tau-silence", "doc-duplicate-effect-id"]);
  });
  it("a retired name is the rule its findings moved to, and stays as typed for the filter", () => {
    const r = selectRules(allRules, "tau-continuer");
    expect(r).toMatchObject({ named: new Set(["tau-crosstalk"]), typed: ["tau-continuer"] });
  });
  it.each(["nope", "tau-silence,nope", ""])("refuses %j", (flag) => {
    expect(selectRules(allRules, flag)).toEqual({ unknown: [flag.split(",").pop()] });
  });
});

it.each<[string | undefined, boolean]>([
  [undefined, false], ["tau-contiguous-split", false], ["doc-duplicate-effect-id", true], ["tau-contiguous-split,doc-duplicate-effect-id", false],
])("--fix --rule %s works on the whole project: %s", (flag, whole) => {
  const r = selectRules(allRules, flag);
  if ("unknown" in r) throw new Error("refused");
  expect(fixesWholeProject(r)).toBe(whole);
});

it("narrowTo keeps the one composition, and shares the rest of the document", () => {
  const { doc } = tierEdit();
  expect(narrowTo(doc, undefined)).toBe(doc);
  const id = doc.compositions[0].id;
  const one = narrowTo(doc, id);
  expect(one.compositions).toEqual([doc.compositions[0]]);
  expect({ ...one, compositions: null }).toEqual({ ...doc, compositions: null });
});

describe("lintReportLines", () => {
  const rules = [{ name: "b" }, { name: "a" }] as unknown as Rule[];
  const doc = { compositions: [], sequenceScenes: [{ id: "scene-don", name: "don" }], mediaLibrary: { mediaRefs: [] } } as never;
  it("rule by rule in the rules' order, then the totals", () => {
    expect(lintReportLines(found({ a: [finding("warn", { fixable: true })], b: [finding("error", { subject: { is: "track", id: "scene-don" } })] }), rules, doc)).toEqual([
      "\n[b] 1 issue(s):", "  ERROR @ track \"don\"", "    a error",
      "\n[a] 1 issue(s):", "  WARN @ the document (fixable)", "    a warn",
      "\n--- Summary ---", "Total issues: 2  (1 fixable)",
    ]);
  });
  it("Clean only when every rule could look", () => {
    expect(lintReportLines(found({}), rules, doc).at(-1)).toBe("Clean.");
    expect(lintReportLines(found({}, [["a", [{ layer: "tracks", all: true, of: [] }]], ["b", [{ layer: "labels", all: false, of: [{ name: "kate", why: "cut short" }] }]]]), rules, doc).slice(-3)).toEqual([
      "not run: a: no track audio", "partly run: b: no usable word labels (`just descript label` makes them) for kate (cut short)", "No issues where the rules could look.",
    ]);
  });
});

it.each<[string, 0 | 1, Record<string, object[]>]>([
  ["nothing found", 0, {}],
  ["warnings and info only", 0, { a: [finding("warn"), finding("info")] }],
  ["one error among warnings", 1, { a: [finding("warn")], b: [finding("warn"), finding("error")] }],
])("lintExit: %s is %i", (_, code, byRule) => {
  expect(lintExit(found(byRule).issuesByRule)).toBe(code);
});

it("describeEdit names the composition, and falls back to the edit itself", () => {
  const project = tierEdit();
  const comp = project.doc.compositions[0];
  expect(describeEdit({ type: "removeCompositionFeatures", compositionId: comp.id, features: ["x"] } as never, project)).toBe(`removeCompositionFeatures: composition "${comp.name}" x`);
  expect(describeEdit({ type: "deleteTau", tauId: "t" } as never, project)).toBe('{"type":"deleteTau","tauId":"t"}');
});
