import { describe, it, expect } from "vitest";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib.js";

// A composition clip with no words is fine when its stretch of the source has no words (a pause);
// it's only Descript's "corrupt alignment" crash when the source has words inside that window.
const doc = (offset: number, duration: number) => ({
  documentVersion: "153.0.1",
  projectId: "p1",
  validity: { isAlignmentValid: true },
  mediaLibrary: {
    mediaRefs: [
      {
        id: "ref-1",
        voiceover: {
          metadata: {
            alignment: [
              { word: "hello", startTime: 1.0, endTime: 1.4 },
              { word: "there", startTime: 1.5, endTime: 1.9 },
            ],
          },
        },
      },
    ],
  },
  compositions: [
    {
      id: "c1",
      name: "edited",
      timeline: {
        superTau: {
          taus: [{ id: "t1", text: { string: "" }, audioSegment: { mediaRefId: "ref-1", offset, duration } }],
        },
        cards: { components: [{ tauAnchor: { tauId: "t1", location: 0 } }] },
      },
    },
  ],
});

const emptyTextErrors = (d: unknown) => validateDocumentDeep(d).errors.filter((e) => e.includes("empty text"));

describe("empty-text clip check", () => {
  it("passes a wordless clip over a silent stretch", () => {
    expect(emptyTextErrors(doc(3, 0.5))).toEqual([]);
  });
  it("flags a wordless clip whose window has words", () => {
    expect(emptyTextErrors(doc(0.8, 1.0))).toHaveLength(1);
  });
});
