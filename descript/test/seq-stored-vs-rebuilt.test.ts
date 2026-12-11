import { describe, it, expect } from "vitest";
import { seqStoredVsRebuiltRule } from "../lib/lint/rules/seq-stored-vs-rebuilt.js";
import type { Issue } from "../lib/lint/types.js";
import type { ResolvedProject } from "../lib/types.js";

describe("seq-stored-vs-rebuilt fix", () => {
  const issue = (fixable: boolean): Issue<"seq-stored-vs-rebuilt"> =>
    ({ rule: "seq-stored-vs-rebuilt", fixable, data: { sequenceMediaRefId: fixable ? "bad" : "warn", spans: [[30.5, 31.6]] } } as unknown as Issue<"seq-stored-vs-rebuilt">);

  it("re-merges only the error-level gaps — a warn is the app's own crosstalk choices", () => {
    const edits = seqStoredVsRebuiltRule.fix!({} as ResolvedProject, [issue(false), issue(true)]);
    expect(edits.map((e) => (e as { sequenceMediaRefId: string }).sequenceMediaRefId)).toEqual(["bad"]);
  });

  it("repairs at the named spots only: a partial rebuild that refreshes comp text, never full + preserveCompText", () => {
    // full + preserveCompText drifted ~470 comp clips on ep123 (2026-12-03); full alone flipped
    // every older crosstalk choice in the shipped comps
    const [edit] = seqStoredVsRebuiltRule.fix!({} as ResolvedProject, [issue(true)]);
    expect(edit).toEqual({ type: "rebuildSequenceAlignment", sequenceMediaRefId: "bad", spans: [[30.5, 31.6]] });
  });
});
