/**
 * What a load prints about text that does not pair with its alignment: what the app would say,
 * whatever the document claims in `validity.isAlignmentValid`. Every edit of ours clears the claim,
 * and the checks that asked it never ran on a document we had written.
 */
import { beforeEach, describe, it, expect, vi } from "vitest";
import { appWarnings } from "../lib/transport/validate-project-lib.js";
import type { DescriptDocument } from "../lib/types.js";

const served = vi.hoisted(() => ({ doc: undefined as unknown }));
vi.mock("../lib/transport/transport.js", async (orig) => ({
  ...(await orig<typeof import("../lib/transport/transport.js")>()),
  api: async (_: string, path: string) => {
    if (path.startsWith("/snapshots/")) return served.doc;
    if (path.endsWith("/sparse_graph")) return { index: 1, snapshot: { id: "s", commit: { ref: "head".repeat(8) } }, commits: [] };
    return { id: "p1", name: "fixture" };
  },
}));
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
import { createBackup, fetchDocument } from "../lib/transport/fetch.js";

// A composition clip with no words is fine when its stretch of the source has no words (a pause);
// it is only "corrupt alignment" to the app when the source has words inside that window.
const doc = (offset: number, duration: number, isAlignmentValid = false) => ({
  documentVersion: "153.0.1",
  projectId: "p1",
  validity: { version: 3, isAlignmentValid },
  mediaLibrary: {
    mediaRefs: [
      {
        id: "ref-1",
        assetGuid: "a1",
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
          taus: [{ id: "t1", text: { string: "", attributes: [] }, audioSegment: { mediaRefId: "ref-1", offset, duration } }],
        },
        cards: { components: [{ tauAnchor: { tauId: "t1", location: 0 } }] },
      },
    },
  ],
});

const corrupt = expect.stringContaining("Document has corrupt text/audio alignment data");
const of = (offset: number, duration: number, claim: boolean) => appWarnings(doc(offset, duration, claim) as unknown as DescriptDocument);

describe.each([true, false])("a clip with no text, isAlignmentValid=%s", (claim) => {
  it("is fine over a silent stretch", () => {
    expect(of(3, 0.5, claim)).not.toContainEqual(corrupt);
  });
  it("is reported when its window has words", () => {
    expect(of(0.8, 1.0, claim)).toContainEqual(corrupt);
  });
  it("is fine when its window has less than half of a word, which is another clip's", () => {
    expect(of(1.85, 0.5, claim)).not.toContainEqual(corrupt);
  });
});

describe("loading a project the app would reject", () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void printed.push(a.join(" ")));
    served.doc = doc(0.8, 1.0);
  });
  it.each([["createBackup", createBackup], ["fetchDocument", fetchDocument]])("%s says so, and still loads it to be repaired", async (_, load) => {
    await expect(load("jwt", "p1")).resolves.toMatchObject({ serverIndex: 1 });
    expect(printed).toContainEqual(expect.stringMatching(/WARN: the app would reject this: Document has corrupt text\/audio alignment data/));
  });
});
