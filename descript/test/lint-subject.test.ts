/**
 * lint-subject.test.ts — what a finding is about (lib/lint/subject.ts), and what follows from it.
 */
import { describe, it, expect } from "vitest";
import { asSeqRefId } from "../lib/id-types.js";
import { clipSubject, compClip, compositionSubject, scopeIn, subjectKey, subjectLabel, type Subject } from "../lib/lint/subject.js";
import type { DescriptDocument } from "../lib/types.js";

/** Two compositions of one name. */
const TWINS = {
  compositions: [{ id: "one", name: "ep" }, { id: "two", name: "ep" }],
  sequenceScenes: [{ id: "scene", name: "adam" }],
  mediaLibrary: { mediaRefs: [{ id: "seq", displayName: "interview" }] },
} as unknown as DescriptDocument;

describe("a finding's subject", () => {
  it("is shown with its own composition, by id: two can have one name", () => {
    expect([scopeIn(compClip("c", "one"), "one", "warn"), scopeIn(compClip("c", "one"), "two", "warn"), scopeIn(compositionSubject("one"), "two", "warn")]).toEqual(["comp", "other", "other"]);
  });

  it("is shown everywhere when it is an error, or no composition's", () => {
    expect(scopeIn(compClip("c", "one"), "two", "error")).toBe("global");
    expect(scopeIn({ is: "sequence", id: asSeqRefId("seq") }, "two", "warn")).toBe("global");
    expect(scopeIn(clipSubject("c", { is: "track", id: "scene" }), "two", "warn"), "a clip drawn in no composition").toBe("other");
  });

  it("has one key and a name to call it by", () => {
    const all: Subject[] = [{ is: "document" }, { is: "id", id: "x" }, { is: "sequence", id: asSeqRefId("seq") }, { is: "recording", id: "seq" }, { is: "track", id: "scene" },
      compositionSubject("one"), compositionSubject("two"), compositionSubject("one", "card"), compClip("c", "one"), compClip("c", "two"), clipSubject("c", { is: "pin", id: "one" })];
    expect(new Set(all.map(subjectKey)).size).toBe(all.length);
    expect(all.map((s) => subjectLabel(s, TWINS))).toEqual(["the document", "id x", 'sequence "interview"', 'recording "interview"', 'track "adam"',
      'composition "ep"', 'composition "ep"', 'composition "ep"', 'clip c of composition "ep"', 'clip c of composition "ep"', "clip c of pin one"]);
  });
});
