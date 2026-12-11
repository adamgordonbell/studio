import { describe, it, expect } from "vitest";
import { scopeEdits, type EditScope } from "../lib/edit-scope.js";
import type { ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";

function project(): ResolvedProject {
  const taus = [
    { id: "n1", text: { string: "", attributes: [] }, audioSegment: { mediaRefId: "NAR", offset: 0, duration: 5 } },
    { id: "i1", text: { string: "", attributes: [] }, audioSegment: { mediaRefId: "INT", offset: 0, duration: 5 } },
  ];
  return { compositions: [{ composition: { name: "draft6", timeline: { superTau: { taus } } }, taus }] } as unknown as ResolvedProject;
}
const scope: EditScope = { name: "Narration", resolved: 'sequence "Narration"', refIds: new Set(["NAR"]) };

describe("scopeEdits", () => {
  it("keeps edits on in-scope clips and drops the rest", () => {
    const edits: Edit[] = [
      { type: "replaceTau", tauId: "n1", newTaus: [] },
      { type: "replaceTau", tauId: "i1", newTaus: [] },
    ];
    const { kept, dropped } = scopeEdits(project(), "draft6", edits, scope);
    expect(kept.map((e) => (e as { tauId: string }).tauId)).toEqual(["n1"]);
    expect(dropped).toBe(1);
  });
  it("refuses edits it can't attribute to one clip", () => {
    expect(() => scopeEdits(project(), "draft6", [{ type: "replaceTau", tauId: "zz", newTaus: [] }], scope)).toThrow(/isn't in the composition/);
    expect(() =>
      scopeEdits(project(), "draft6", [{ type: "addComposition", name: "x", specs: [] } as Edit], scope),
    ).toThrow(/can't scope/);
  });
});
