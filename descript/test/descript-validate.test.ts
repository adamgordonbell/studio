import { describe, it, expect } from "vitest";
import { validateDocumentStructure, validateDocumentDeep } from "../lib/validate-project-lib";
import {
  makeTau,
  makeTrack,
  assertMediaRefsExist,
  invalidateAlignment,
} from "../lib/doc-helpers";
import { cleanDanglingAnchors } from "../lib/store/anchors";
import type { AlignmentWord, DescriptDocument, Timeline } from "../lib/types";

/** Minimal valid document — passes all checks. */
function minimalDoc(overrides: Partial<DescriptDocument> = {}): DescriptDocument {
  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [] },
    compositions: [],
    transcripts: [],
    ...overrides,
  };
}

/** Minimal scene with one tau (no mediaRef reference to avoid cross-ref noise). */
function makeScene(
  opts: {
    name?: string;
    taus?: any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    noAudioTrack?: unknown;
    cards?: unknown;
    pins?: unknown;
    cues?: unknown;
  } = {},
) {
  const taus = opts.taus ?? [
    {
      id: "tau-1",
      text: { string: "hello", attributes: [] },
    },
  ];
  return {
    id: "scene-1",
    name: opts.name ?? "Test Scene",
    timeline: {
      id: "tl-1",
      superTau: { id: "st-1", taus },
      ...(opts.noAudioTrack !== undefined ? { noAudioTrack: opts.noAudioTrack } : {}),
      ...(opts.cards !== undefined ? { cards: opts.cards } : {}),
      ...(opts.pins !== undefined ? { pins: opts.pins } : {}),
      ...(opts.cues !== undefined ? { cues: opts.cues } : {}),
    },
  };
}

// --- Structural validation ---

describe("validateDocumentStructure", () => {
  it("passes on minimal valid document", () => {
    const result = validateDocumentStructure(minimalDoc());
    expect(result.errors).toEqual([]);
  });

  it("errors on null", () => {
    const result = validateDocumentStructure(null);
    expect(result.errors).toContainEqual(expect.stringContaining("null/undefined"));
  });

  it("errors on missing required fields", () => {
    const result = validateDocumentStructure({});
    expect(result.errors).toContainEqual(expect.stringContaining("documentVersion"));
    expect(result.errors).toContainEqual(expect.stringContaining("projectId"));
    expect(result.errors).toContainEqual(expect.stringContaining("mediaLibrary"));
  });

  it("errors when mediaRefs is not an array", () => {
    const result = validateDocumentStructure({
      documentVersion: "1.0.0",
      projectId: "x",
      mediaLibrary: { mediaRefs: "not-array" },
    });
    expect(result.errors).toContainEqual(expect.stringContaining("mediaRefs is not an array"));
  });

  it("errors when composition tau references missing mediaRef", () => {
    const doc = minimalDoc({
      mediaLibrary: { mediaRefs: [{ id: "ref-1" }] },
      compositions: [
        makeScene({
          taus: [
            {
              id: "tau-1",
              text: { string: "hi", attributes: [] },
              audioSegment: { mediaRefId: "ref-MISSING", offset: 0, duration: 1 },
            },
          ],
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentStructure(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("missing mediaRef"));
  });
});

// --- Deep validation ---

describe("validateDocumentDeep", () => {
  it("passes on minimal valid document", () => {
    const result = validateDocumentDeep(minimalDoc());
    expect(result.errors).toEqual([]);
  });

  // --- Voiceover metadata ---

  it("errors when voiceover exists but metadata is missing", () => {
    const doc = minimalDoc({
      mediaLibrary: {
        mediaRefs: [{ id: "ref-1", voiceover: {} }],
      },
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("has voiceover but no metadata"));
  });

  it("errors on columnar alignment format", () => {
    const doc = minimalDoc({
      mediaLibrary: {
        mediaRefs: [
          {
            id: "ref-1",
            voiceover: {
              metadata: {
                // deliberately the WRONG (columnar) shape — the validator must reject it
                alignment: [
                  ["word", "startTime", "endTime"], // header row
                  ["hello", 0, 1],
                ] as unknown as AlignmentWord[],
              },
            },
          },
        ],
      },
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("columnar format"));
  });

  it("errors on wrong alignment field names (start/end instead of startTime/endTime)", () => {
    const doc = minimalDoc({
      mediaLibrary: {
        mediaRefs: [
          {
            id: "ref-1",
            voiceover: {
              metadata: {
                alignment: [{ word: "hi", start: 0, end: 1 }] as any, // eslint-disable-line @typescript-eslint/no-explicit-any
              },
            },
          },
        ],
      },
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("'start'/'end' instead of 'startTime'/'endTime'"));
  });

  // --- Validity consistency ---

  it.each([true, false])("errors on a voiceover with no metadata, isAlignmentValid=%s", (isAlignmentValid) => {
    const doc = minimalDoc({
      mediaLibrary: {
        mediaRefs: [{ id: "ref-1", voiceover: {} }],
      },
      validity: { version: 3, isAlignmentValid },
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("has voiceover but no metadata"));
  });

  // --- Track structure ---

  it("errors when track is a bare array instead of object", () => {
    const doc = minimalDoc({
      compositions: [makeScene({ noAudioTrack: [1, 2, 3] })] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("noAudioTrack"));
    expect(result.errors).toContainEqual(expect.stringContaining("got array"));
  });

  it("errors when track is a boolean", () => {
    const doc = minimalDoc({
      compositions: [makeScene({ cards: true })] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("cards"));
    expect(result.errors).toContainEqual(expect.stringContaining("got boolean"));
  });

  it("errors when track.components is not an array", () => {
    const doc = minimalDoc({
      compositions: [
        makeScene({
          noAudioTrack: { id: "t-1", type: "noAudioTrackComponentList", components: "bad" },
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("components must be an array"));
  });

  it("passes when track is a proper object", () => {
    const doc = minimalDoc({
      compositions: [
        makeScene({
          noAudioTrack: { id: "t-1", type: "noAudioTrackComponentList", components: [] },
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    const trackErrors = result.errors.filter((e) => e.includes("noAudioTrack"));
    expect(trackErrors).toEqual([]);
  });

  // --- text.attributes ---

  it("errors when tau text.attributes is undefined", () => {
    const doc = minimalDoc({
      compositions: [
        makeScene({
          taus: [{ id: "tau-1", text: { string: "hi" } }],
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("text.attributes must be an array"));
  });

  it("passes when text.attributes is empty array", () => {
    const doc = minimalDoc({
      compositions: [
        makeScene({
          taus: [{ id: "tau-1", text: { string: "hi", attributes: [] } }],
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    const attrErrors = result.errors.filter((e) => e.includes("text.attributes"));
    expect(attrErrors).toEqual([]);
  });

  // --- SuperTau must have taus ---

  it("errors when superTau.taus is empty", () => {
    const doc = minimalDoc({
      compositions: [makeScene({ taus: [] })] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("superTau.taus must be a non-empty array"));
  });

  // --- Transcript validation ---

  it("errors when transcript is missing transcriptVoiceoverRefId", () => {
    const doc = minimalDoc({
      transcripts: [
        {
          id: "t-1",
          name: "Track 1",
          timeline: {
            id: "tl-1",
            superTau: { id: "st-1", taus: [{ id: "tau-1", text: { string: "", attributes: [] } }] },
          },
        },
      ] as unknown as DescriptDocument["transcripts"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("missing transcriptVoiceoverRefId"));
  });

  it("errors when transcriptVoiceoverRefId references missing mediaRef", () => {
    const doc = minimalDoc({
      mediaLibrary: { mediaRefs: [{ id: "ref-1" }] },
      transcripts: [
        {
          id: "t-1",
          name: "Track 1",
          transcriptVoiceoverRefId: "ref-MISSING",
          timeline: {
            id: "tl-1",
            superTau: { id: "st-1", taus: [{ id: "tau-1", text: { string: "", attributes: [] } }] },
          },
        },
      ] as unknown as DescriptDocument["transcripts"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("not found in mediaLibrary"));
  });

  it("passes when transcript has valid voiceoverRefId", () => {
    const doc = minimalDoc({
      mediaLibrary: { mediaRefs: [{ id: "ref-1" }] },
      transcripts: [
        {
          id: "t-1",
          name: "Track 1",
          transcriptVoiceoverRefId: "ref-1",
          timeline: {
            id: "tl-1",
            superTau: { id: "st-1", taus: [{ id: "tau-1", text: { string: "", attributes: [] } }] },
          },
        },
      ] as unknown as DescriptDocument["transcripts"],
    });
    const result = validateDocumentDeep(doc);
    const transcriptErrors = result.errors.filter((e) => e.includes("transcript") || e.includes("Transcript"));
    expect(transcriptErrors).toEqual([]);
  });

  // --- Component tauAnchor integrity ---

  it("errors when component tauAnchor references non-existent tau", () => {
    const doc = minimalDoc({
      compositions: [
        makeScene({
          cards: {
            id: "cards-1",
            type: "cardTrackComponentList",
            components: [{ id: "c-1", tauAnchor: { tauId: "tau-MISSING", location: 0 } }],
          },
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.errors).toContainEqual(expect.stringContaining("tauAnchor references tau"));
    expect(result.errors).toContainEqual(expect.stringContaining("does not exist"));
  });

  it("passes when component tauAnchor references valid tau", () => {
    const doc = minimalDoc({
      compositions: [
        makeScene({
          cards: {
            id: "cards-1",
            type: "cardTrackComponentList",
            components: [{ id: "c-1", tauAnchor: { tauId: "tau-1", location: 0 } }],
          },
        }),
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    const anchorErrors = result.errors.filter((e) => e.includes("tauAnchor"));
    expect(anchorErrors).toEqual([]);
  });

  // --- Non-sequence mediaRef assetJson ---

  it("warns when non-sequence mediaRef is missing assetJson", () => {
    const doc = minimalDoc({
      mediaLibrary: {
        mediaRefs: [{ id: "ref-1", audio: { duration: 10 } }],
      },
    });
    const result = validateDocumentDeep(doc);
    expect(result.warnings).toContainEqual(expect.stringContaining("non-sequence ref without assetJson"));
  });

  it("does not warn when sequence mediaRef has no assetJson", () => {
    const doc = minimalDoc({
      mediaLibrary: {
        mediaRefs: [
          {
            id: "ref-1",
            audio: { duration: 10, trackSceneIds: ["scene-1", "scene-2"] },
          },
        ],
      },
    });
    const result = validateDocumentDeep(doc);
    const assetWarnings = result.warnings.filter((w) => w.includes("assetJson"));
    expect(assetWarnings).toEqual([]);
  });

  // --- Component ordering ---

  it("warns when components are out of order", () => {
    const doc = minimalDoc({
      compositions: [
        {
          id: "scene-1",
          name: "Test",
          timeline: {
            id: "tl-1",
            superTau: {
              id: "st-1",
              taus: [
                { id: "tau-1", text: { string: "a", attributes: [] } },
                { id: "tau-2", text: { string: "b", attributes: [] } },
              ],
            },
            cards: {
              id: "cards-1",
              type: "cardTrackComponentList",
              components: [
                { id: "c-2", tauAnchor: { tauId: "tau-2", location: 0 } },
                { id: "c-1", tauAnchor: { tauId: "tau-1", location: 0 } }, // out of order
              ],
            },
          },
        },
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    expect(result.warnings).toContainEqual(expect.stringContaining("not sorted by tauAnchor"));
  });

  it("passes when components are properly ordered", () => {
    const doc = minimalDoc({
      compositions: [
        {
          id: "scene-1",
          name: "Test",
          timeline: {
            id: "tl-1",
            superTau: {
              id: "st-1",
              taus: [
                { id: "tau-1", text: { string: "a", attributes: [] } },
                { id: "tau-2", text: { string: "b", attributes: [] } },
              ],
            },
            cards: {
              id: "cards-1",
              type: "cardTrackComponentList",
              components: [
                { id: "c-1", tauAnchor: { tauId: "tau-1", location: 0 } },
                { id: "c-2", tauAnchor: { tauId: "tau-2", location: 0 } },
              ],
            },
          },
        },
      ] as DescriptDocument["compositions"],
    });
    const result = validateDocumentDeep(doc);
    const orderWarnings = result.warnings.filter((w) => w.includes("sorted"));
    expect(orderWarnings).toEqual([]);
  });
});

// --- doc-helpers ---

describe("makeTau", () => {
  it("always includes text.attributes as empty array", () => {
    const tau = makeTau({ text: "hello\n", duration: 1 });
    expect(tau.text.attributes).toEqual([]);
    expect(tau.text.string).toBe("hello\n");
  });

  it("generates a UUID id", () => {
    const tau = makeTau({ text: "", duration: 0 });
    expect(tau.id).toMatch(/^[0-9a-f]{8}-/);
  });

  it("builds audioSegment with mediaRefId when provided", () => {
    const tau = makeTau({ text: "hi\n", mediaRefId: "ref-1", offset: 5, duration: 10 });
    expect(tau.audioSegment).toBeDefined();
    expect(tau.audioSegment!.mediaRefId).toBe("ref-1");
    expect(tau.audioSegment!.offset).toBe(5);
    expect(tau.audioSegment!.duration).toBe(10);
    expect(tau.audioSegment!.gain).toBe(1);
    expect(tau.audioSegment!.speed).toBe(1);
    expect(tau.audioSegment!.effects).toEqual([]);
  });

  it("builds audioSegment without mediaRefId for spacers (gain=0)", () => {
    const tau = makeTau({ text: "\n", duration: 2, gain: 0 });
    expect(tau.audioSegment).toBeDefined();
    expect(tau.audioSegment!.mediaRefId).toBeUndefined();
    expect(tau.audioSegment!.gain).toBe(0);
    expect(tau.audioSegment!.duration).toBe(2);
  });

  it("includes audioSegment even for duration=0 script clips", () => {
    const tau = makeTau({ text: "script\n", duration: 0, isScriptClip: true });
    expect(tau.audioSegment).toBeDefined();
    expect(tau.audioSegment!.offset).toBe(0);
    expect(tau.audioSegment!.duration).toBe(0);
    expect(tau.isScriptClip).toBe(true);
  });

  it("defaults boolean fields", () => {
    const tau = makeTau({ text: "hi\n", duration: 1 });
    expect(tau.ignoreAlignment).toBe(false);
    expect(tau.isBlocked).toBe(false);
    expect(tau.isScriptClip).toBe(false);
  });

  it("respects isScriptClip override", () => {
    const tau = makeTau({ text: "script\n", duration: 0, isScriptClip: true });
    expect(tau.isScriptClip).toBe(true);
  });

  it("respects suppressAutoMerge override", () => {
    const tau = makeTau({ text: "hi\n", mediaRefId: "ref-1", duration: 1, suppressAutoMerge: true });
    expect(tau.audioSegment!.suppressAutoMerge).toBe(true);
  });
});

describe("makeTrack", () => {
  it("creates track with type, id, and empty components", () => {
    const track = makeTrack("noAudioTrack");
    expect(track.type).toBe("noAudioTrack");
    expect(track.id).toMatch(/^[0-9a-f]{8}-/);
    expect(track.components).toEqual([]);
  });

  it("uses provided components", () => {
    const components = [{ type: "markerComponent", id: "c-1", components: [] }];
    const track = makeTrack("cardTrack", components as unknown as typeof track.components);
    expect(track.components).toBe(components);
  });
});

describe("assertMediaRefsExist", () => {
  it("passes when all mediaRefIds exist", () => {
    const taus = [
      makeTau({ text: "hi\n", mediaRefId: "ref-1", duration: 1 }),
      makeTau({ text: "lo\n", mediaRefId: "ref-2", duration: 1 }),
    ];
    expect(() => {
      assertMediaRefsExist(taus, new Set(["ref-1", "ref-2"]));
    }).not.toThrow();
  });

  it("passes for taus without mediaRefId (spacers/script clips)", () => {
    const taus = [makeTau({ text: "\n", duration: 1, gain: 0 })];
    expect(() => {
      assertMediaRefsExist(taus, new Set());
    }).not.toThrow();
  });

  it("throws when a tau references a missing mediaRefId", () => {
    const taus = [makeTau({ text: "hi\n", mediaRefId: "ref-MISSING", duration: 1 })];
    expect(() => {
      assertMediaRefsExist(taus, new Set(["ref-1"]));
    }).toThrow(/ref-MISS/);
  });
});

describe("cleanDanglingAnchors", () => {
  function timelineWith(tauIds: string[], components: Record<string, unknown>[]): Timeline {
    return {
      id: "tl-1",
      superTau: {
        id: "st-1",
        taus: tauIds.map((id) => ({ id, text: { string: "", attributes: [] } })),
      },
      cards: {
        type: "cardTrack",
        id: "cards-1",
        components: components as Timeline["cards"] extends { components: infer C } ? C : never,
      },
    } as Timeline;
  }

  it("removes components anchored to non-existent taus", () => {
    const tl = timelineWith(
      ["tau-1"],
      [
        { id: "c-1", tauAnchor: { tauId: "tau-1", location: 0 } },
        { id: "c-2", tauAnchor: { tauId: "tau-GONE", location: 0 } },
      ],
    );
    const removed = cleanDanglingAnchors(tl).length;
    expect(removed).toBe(1);
    expect(tl.cards!.components).toHaveLength(1);
  });

  it("keeps components without tauAnchor", () => {
    const tl = timelineWith(
      ["tau-1"],
      [
        { id: "c-1" }, // no tauAnchor — kept
      ],
    );
    const removed = cleanDanglingAnchors(tl).length;
    expect(removed).toBe(0);
  });

  it("returns 0 when nothing to clean", () => {
    const tl = timelineWith(["tau-1"], [{ id: "c-1", tauAnchor: { tauId: "tau-1", location: 0 } }]);
    expect(cleanDanglingAnchors(tl)).toEqual([]);
  });

  it("cleans all four track types", () => {
    const tl: Timeline = {
      id: "tl-1",
      superTau: { id: "st-1", taus: [{ id: "tau-1", text: { string: "", attributes: [] } }] },
      noAudioTrack: {
        type: "noAudioTrack",
        id: "t1",
        components: [{ id: "c1", tauAnchor: { tauId: "tau-GONE", location: 0 } }] as never[],
      },
      cards: {
        type: "cardTrack",
        id: "t2",
        components: [{ id: "c2", tauAnchor: { tauId: "tau-GONE", location: 0 } }] as never[],
      },
      pins: {
        type: "pinsTrack",
        id: "t3",
        components: [{ id: "c3", tauAnchor: { tauId: "tau-GONE", location: 0 } }] as never[],
      },
      cues: {
        type: "cueTrack",
        id: "t4",
        components: [{ id: "c4", tauAnchor: { tauId: "tau-GONE", location: 0 } }] as never[],
      },
    };
    const removed = cleanDanglingAnchors(tl).length;
    expect(removed).toBe(4);
  });
});

describe("invalidateAlignment", () => {
  it("sets isAlignmentValid to false", () => {
    const doc = minimalDoc({ validity: { version: 3, isAlignmentValid: true } });
    invalidateAlignment(doc);
    expect(doc.validity!.isAlignmentValid).toBe(false);
  });

  it("is a no-op when validity is missing", () => {
    const doc = minimalDoc();
    expect(() => {
      invalidateAlignment(doc);
    }).not.toThrow();
  });
});
