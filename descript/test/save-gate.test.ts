/**
 * One gate for every save (lib/save-gate.ts): what it says of a problem, and that the editor's save and the
 * command line's refuse the same documents, for damage a save makes and damage the project already had.
 */
import { describe, expect, it } from "vitest";
import { checker } from "../cli/fst-save-checker.js";
import { refusalText } from "../lib/fst/save-batch.js";
import { saveGate, saveProblems } from "../lib/save-gate.js";
import { saveFindings } from "../lib/store/project-store.js";
import { diff } from "../lib/transport/fst-differ.js";
import type { DescriptDocument } from "../lib/types.js";
import { clipsOf, volume } from "./edit-table-fixtures.js";
import { DAMAGE, whole } from "./gate-damage.js";

/** What the editor's save says of `edited` in a project opened as `opened`: its worker's own code. */
function editorSays(opened: DescriptDocument, edited: DescriptDocument) {
  const ask = checker();
  ask({ doc: structuredClone(opened) });
  const r = ask({ id: 1, delta: structuredClone(diff(opened, edited)) });
  if (!r || "error" in r) throw new Error(r?.error ?? "no answer");
  return r.problems;
}

describe("the save gate", () => {
  it("lets a whole document by", () => {
    expect(saveGate(whole(), whole())).toEqual([]);
  });

  describe.each(Object.entries(DAMAGE))("%s", (_name, { rule, make, old }) => {
    it("a save that makes it is refused, with the rule, the object and a sentence, in the editor as on the command line", () => {
      const said = saveGate(whole(), make());
      const own = said.find((p) => p.by === rule);
      expect(own).toMatchObject({ by: rule, policy: old === "refused" ? "always" : "new" });
      expect(own?.id).toBeTruthy();
      expect(own?.message).toMatch(/\w+ \w+/);
      expect(own).not.toHaveProperty("old");
      expect(editorSays(whole(), make())).toEqual(said);
      expect(saveFindings(whole(), make()).length).toBe(said.length);
      expect(refusalText(said, make(), 1).error).toMatch(/^⚠ edit undone: Descript would refuse the project/);
    });

    it(`and one that was there before is ${old}, in the editor as on the command line`, () => {
      const said = saveGate(make(), make());
      expect(said.every((p) => p.old)).toBe(true);
      expect(said.some((p) => p.by === rule)).toBe(old === "refused");
      expect(editorSays(make(), make())).toEqual(said);
      if (said.length) expect(refusalText(said, make(), 1).error).toMatch(/^⚠ edit undone: \d problems? the project already had stops? every save$/);
      expect(saveGate(make(), make(), { oldFindingsOk: true })).toEqual([]);
    });
  });

  it("reports an effect's shared id and refuses nothing for it", () => {
    const doc = whole();
    clipsOf(doc)[1].audioSegment!.effects = [volume("cut-1-volume")];
    expect(saveProblems(doc).filter((p) => p.by === "doc-duplicate-id").map((p) => [p.by, p.policy])).toEqual([["doc-duplicate-id", "report"]]);
    expect(saveGate(whole(), doc)).toEqual([]);
  });
});
