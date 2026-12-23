/**
 * lint-tau-trim-candidate.test.ts — the candidates come from the project's own label folder, the
 * one every lint cache stamps, wherever the command was run from.
 */
import { asRef } from "../lib/clock-types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTau } from "../lib/doc-helpers.js";
import { runRule } from "../lib/lint/index.js";
import { contextKey } from "../lib/lint/reuse.js";
import { lintCacheKey } from "../lib/fst/lint-cache.js";
import { tauTrimCandidateRule } from "../lib/lint/rules/tau-trim-candidate.js";
import type { DescriptDocument } from "../lib/types.js";

const DOC = {
  projectId: "doc-id",
  mediaLibrary: { mediaRefs: [{ id: "r" }] },
  compositions: [{ id: "c", name: "draft", timeline: { superTau: { taus: [0, 20, 40, 60, 80].map((t) => makeTau({ text: "so like yeah", offset: asRef(t), duration: 5, mediaRefId: "r" })) } } }],
} as unknown as DescriptDocument;
const write = (dir: string, text: string, projectId?: string) =>
  fs.writeFileSync(path.join(dir, `trim-candidates-${text}.json`), JSON.stringify({ projectId, candidates: [{ text, srcStart: 21, srcEnd: 21.2 }] }));

describe("tau-trim-candidate", () => {
  let dir: string, elsewhere: string, cwd: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "labels-"));
    elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "cwd-"));
    cwd = process.cwd();
  });
  afterEach(() => {
    process.chdir(cwd);
    for (const d of [dir, elsewhere]) fs.rmSync(d, { recursive: true });
  });
  const found = () => runRule(tauTrimCandidateRule, DOC, { labelsDir: dir }).map((i) => [i.data.text, i.data.compTime]);

  it("reads the project's label folder, not a .labels under the folder it was run from", () => {
    write(dir, "ours");
    fs.mkdirSync(path.join(elsewhere, ".labels"));
    write(path.join(elsewhere, ".labels"), "theirs");
    process.chdir(elsewhere);
    expect(found()).toEqual([["ours", expect.closeTo(6.1, 6)]]);
  });

  it("says once that a file could not be read, and reads the others", () => {
    write(dir, "ours");
    fs.writeFileSync(path.join(dir, "trim-candidates-cut-off.json"), '{"candidates": [{"te');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect([found(), found()].map((f) => f.length)).toEqual([1, 1]);
      expect(warn.mock.calls.flat()).toEqual([expect.stringContaining("trim-candidates-cut-off.json: ")]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a file made for another document is not this one's", () => {
    write(dir, "other", "another-doc");
    expect(found()).toEqual([]);
  });

  it("a candidate file that appears is a new key for both lint caches", () => {
    const keys = () => [contextKey({ doc: DOC, labelsDir: dir }), lintCacheKey({ docHash: "d", scope: null, code: "c", dirs: [dir], files: [] })];
    const before = keys();
    write(dir, "ours");
    keys().forEach((k, i) => expect(k).not.toBe(before[i]));
  });
});
