/**
 * The save gate — the structural lint assertions ProjectStore.save (and `descript validate`)
 * run on top of validateDocumentDeep. Until 2026-09-26 the duplicate-id rules only ran under
 * `descript lint`, so a copy-composition that duplicated 22 card-layer ids committed cleanly
 * and locked a real project.
 *
 * ProjectStore is exercised with the transport mocked: load() hands back a fixture document,
 * and a save that passes the gate reaches editProjectInPlace while one that fails never does.
 */

import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { lintForSave } from "../lib/save-gate.js";
import { saveGateRules, saveGateNoNewRules, isDocOnly } from "../lib/lint/index.js";
import { appProblems } from "../lib/app-validate.js";
import { docDuplicateIdRule } from "../lib/lint/rules/doc-duplicate-id.js";
import { makeTau } from "../lib/doc-helpers.js";
import type { CardBoundaryComponent, Composition, DescriptDocument } from "../lib/types.js";

vi.mock("../lib/transport/fetch.js", () => ({ createBackup: vi.fn() }));
vi.mock("../lib/transport/projects.js", () => ({ editProjectInPlace: vi.fn(), listProjects: vi.fn() }));

import { createBackup } from "../lib/transport/fetch.js";
import { editProjectInPlace } from "../lib/transport/projects.js";
import { checker } from "../cli/fst-save-checker.js";
import { diff } from "../lib/transport/fst-differ.js";
import { ProjectStore, saveFindings } from "../lib/store/project-store.js";
import { runRule } from "../lib/lint/inputs.js";

const effect = (id: string) => ({
  id,
  type: "com.descript.smartTransition",
  keyframes: [{ offset: 0, value: [1] }],
  isDisabled: false,
});

function comp(id: string, layerIds: string[]): Composition {
  const tau = makeTau({ text: "hello\n", duration: 1.0, mediaRefId: "ref-1", offset: asTrack(0) });
  return {
    id,
    name: id,
    timeline: {
      id: `tl-${id}`,
      superTau: { id: `st-${id}`, taus: [tau] },
      noAudioTrack: { type: "trackComponentList", id: `marks-${id}`, components: [] },
      pins: { type: "trackComponentList", id: `pins-${id}`, components: [] },
      cards: {
        id: `cards-${id}`,
        type: "cardTrack",
        components: [
          {
            type: "cardBoundaryComponent",
            id: `card-${id}`,
            tauAnchor: { tauId: tau.id, location: 0 },
            sortTiebreaker: 0.001,
            layers: layerIds.map((lid) => ({
              id: lid,
              effects: [],
              isHidden: false,
              isLocked: false,
              sourceSceneId: id,
              sequenceSceneId: "cam",
            })),
            effects: [],
            videoFades: { fadeInDuration: -0.4, headTransitionEffect: effect(`fx-${id}`) },
          } as CardBoundaryComponent,
        ],
      },
    },
  } as Composition;
}

function doc(compositions: Composition[]): DescriptDocument {
  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [{ id: "ref-1", assetGuid: "asset-1" } as never] }, // the taus' media, so validateDocumentDeep is quiet
    compositions,
    sequenceScenes: [{ id: "cam", name: "cam", timeline: { id: "tl-camera", superTau: { id: "st-camera", taus: [] } } } as never], // the cards' picture
    transcripts: [],
  } as DescriptDocument;
}

/** A doc whose ref-1 alignment says "hello world"; `texts` are the composition taus' text over it. */
function driftDoc(texts: string[]): DescriptDocument {
  const d = doc(texts.map((t, i) => {
    const c = comp(`c${i}`, [`layer-c${i}`]);
    const tau = c.timeline!.superTau!.taus[0];
    tau.id = `tau-c${i}`;
    (c.timeline.cards!.components[0] as CardBoundaryComponent).tauAnchor.tauId = tau.id;
    tau.text = { ...tau.text, string: t };
    return c;
  }));
  (d.mediaLibrary!.mediaRefs[0] as unknown as Record<string, unknown>).voiceover = {
    metadata: { alignment: [{ word: "hello", startTime: 0, endTime: 0.4 }, { word: "world", startTime: 0.5, endTime: 0.9 }] },
  };
  return d;
}

describe("save gate — no-new text drift", () => {
  it("tau-text-drift is a no-new rule", () => {
    expect(saveGateNoNewRules.map((r) => r.name)).toEqual(["tau-text-drift", "seq-alignment-source-schema"]);
  });

  it("without a baseline (validate) every drifted tau is reported", () => {
    expect(lintForSave(driftDoc(["hello world\n", "hello\n"])).filter((l) => l.startsWith("tau-text-drift"))).toHaveLength(1);
  });

  it("a save that ADDS drift is blocked; drift already in the loaded doc is not", () => {
    const loaded = driftDoc(["hello world\n", "hello\n"]); // c1 already drifts
    expect(lintForSave(driftDoc(["hello world\n", "hello\n"]), loaded)).toEqual([]);
    const added = lintForSave(driftDoc(["hello\n", "hello\n"]), loaded); // c0 newly drifts
    expect(added).toHaveLength(1);
    expect(added[0]).toContain("tau-c0");
  });
});

describe("save gate — no new problem the app would reject", () => {
  const good = () => driftDoc(["hello world\n", "hello world\n"]);
  const tau = (d: DescriptDocument, i: number) => d.compositions[i].timeline.superTau.taus[0];
  /** A pinned layer playing the same recording. */
  const pin = (text: string) => {
    const c = comp("pin-1", []);
    c.timeline.superTau.taus[0].text.string = text;
    c.timeline.cards!.components = [];
    return { ...c, type: "pin" } as never;
  };

  it("a struck clip whose text goes stale", () => {
    const loaded = good();
    tau(loaded, 1).isBlocked = true;
    const edited = structuredClone(loaded);
    tau(edited, 1).text.string = "hello\n";
    const lines = lintForSave(edited, loaded);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^tau-text-drift: composition "c1" tau tau-c1/);
    expect(lintForSave(structuredClone(edited), edited)).toEqual([]); // the project's own, not this save's
  });

  it("a pinned layer whose text is not its alignment's", () => {
    const edited = good();
    edited.pinScenes = [pin("hello there world\n")];
    expect(lintForSave(edited, good())).toEqual([expect.stringMatching(/^tau-text-drift: pin /)]);
    edited.pinScenes = [pin("Hello, world!\n")];
    expect(lintForSave(edited, good())).toEqual([]);
  });

  it("a reference to something that is not there", () => {
    const edited = good();
    tau(edited, 0).defaultSpeaker = { speakerId: "nobody" };
    expect(lintForSave(edited, good())).toEqual(["app would reject: Missing speaker object with id: nobody, referenced from: compositions>0>timeline>superTau>taus>0>defaultSpeaker>speakerId"]);
  });

  it("says once what a rule already said", () => {
    expect(lintForSave(driftDoc(["hello\n", "hello world\n"]), good())).toEqual([expect.stringMatching(/^tau-text-drift: /)]);
  });

  it("and says another problem whose id starts like the one a rule named", () => {
    const doc = driftDoc(["hello world\n", "hello world\n"]);
    for (const c of doc.compositions) {
      const cards = c.timeline.cards!;
      cards.components = comp("c0", ["deadbeef-1"]).timeline.cards!.components.map((card) => ({
        ...(card as CardBoundaryComponent), id: "deadbeef-2", tauAnchor: { tauId: c.timeline.superTau.taus[0].id, location: 0 }, videoFades: undefined }));
    }
    expect(lintForSave(doc, good())).toEqual([expect.stringMatching(/^doc-duplicate-id: .*deadbeef-1/), expect.stringMatching(/^app would reject: Multiple .* same id: deadbeef-2/)]);
  });

  it("and says another problem, though the drifted text has the name of what it is about", () => {
    const edited = driftDoc(["hello world\n", "hello nobody\n"]);
    tau(edited, 0).defaultSpeaker = { speakerId: "nobody" };
    expect(lintForSave(edited, good())).toEqual([expect.stringMatching(/^tau-text-drift: .*nobody/), expect.stringMatching(/^app would reject: Missing speaker/)]);
  });
});

describe("save gate — what the project already had", () => {
  it("a doubled id is refused even when old, unless the edit names no clip by id", () => {
    const loaded = doc([comp("a", ["layer-dup"]), comp("b", ["layer-dup"])]);
    const edited = structuredClone(loaded);
    expect(saveFindings(loaded, edited)).toEqual([expect.stringMatching(/^doc-duplicate-id: card layer/)]);
    expect(saveFindings(loaded, edited, { oldFindingsOk: true })).toEqual([]);
    edited.compositions[1].timeline.superTau.taus[0].id = edited.compositions[0].timeline.superTau.taus[0].id;
    (edited.compositions[1].timeline.cards!.components[0] as CardBoundaryComponent).tauAnchor.tauId = edited.compositions[0].timeline.superTau.taus[0].id;
    expect(saveFindings(loaded, edited, { oldFindingsOk: true })).toEqual([expect.stringMatching(/^doc-duplicate-id: tau id/)]);
  });

  it("a problem is the same one after its words change, and one more of it is another", () => {
    const loaded = doc([comp("a", ["layer-dup"]), comp("b", ["layer-dup"])]);
    const edited = structuredClone(loaded);
    for (const d of [loaded, edited]) d.compositions[0].timeline.cards!.components = []; // "Composition "a" has 1 taus but no card boundary"
    edited.compositions[0].name = "renamed";
    edited.compositions[1].name = "renamed too";
    expect(saveFindings(loaded, edited, { oldFindingsOk: true })).toEqual([]);
    edited.compositions.push(comp("c", ["layer-dup"]));
    loaded.compositions[0].timeline.cards!.components = comp("a", ["layer-dup"]).timeline.cards!.components;
    expect(saveFindings(loaded, { ...edited, compositions: [loaded.compositions[0], ...edited.compositions.slice(1)] }, { oldFindingsOk: true })).toEqual([expect.stringMatching(/^doc-duplicate-id: .*3×/)]);
  });

  it("a track clip that already drifted is the same finding when its words change", () => {
    const loaded = driftDoc(["hello world\n"]);
    const t = makeTau({ text: "hello there\n", duration: 1.0, mediaRefId: "ref-1", offset: asTrack(0) });
    loaded.sequenceScenes![0].timeline.superTau.taus = [t];
    const edited = structuredClone(loaded);
    edited.sequenceScenes![0].timeline.superTau.taus[0].text.string = "hello again there\n";
    expect(saveFindings(loaded, edited)).toEqual([]);
    loaded.sequenceScenes![0].timeline.superTau.taus[0].text.string = "hello world\n";
    expect(saveFindings(loaded, edited)).toContainEqual(expect.stringContaining("text/alignment drift"));
  });
});

describe("saveGateRules", () => {
  it("is exactly the document-validity rules, all audio-free", () => {
    expect(saveGateRules.map((r) => r.name)).toEqual([
      "doc-duplicate-id",
      "comp-components-unordered",
      "comp-video-card-no-source",
    ]);
    for (const r of saveGateRules) expect(isDocOnly(r)).toBe(true);
  });
});

describe("lintForSave", () => {
  it("is empty on a clean document", () => {
    expect(lintForSave(doc([comp("a", ["layer-a"]), comp("b", ["layer-b"])]))).toEqual([]);
  });

  it("names the rule and the finding for a duplicated card-layer id", () => {
    const lines = lintForSave(doc([comp("a", ["layer-dup"]), comp("b", ["layer-dup"])]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^doc-duplicate-id: card layer id layer-dup appears 2×/);
  });

  it("refuses a duplicated tau id, and not a duplicated effect id: the app accepts that", () => {
    const a = comp("a", ["layer-a"]);
    const b = comp("b", ["layer-b"]);
    (b.timeline.cards!.components[0] as CardBoundaryComponent).videoFades!.headTransitionEffect = effect("fx-a");
    b.timeline.superTau.taus[0].id = a.timeline.superTau.taus[0].id;
    (b.timeline.cards!.components[0] as CardBoundaryComponent).tauAnchor.tauId = a.timeline.superTau.taus[0].id;
    expect(runRule(docDuplicateIdRule, doc([a, b])).map((i) => i.data.category).sort()).toEqual(["effect", "tau"]);
    expect(lintForSave(doc([a, b]))).toEqual([expect.stringMatching(/^doc-duplicate-id: tau id/)]);
  });
});

describe("a sequence's alignmentSource", () => {
  const withSource = (src: unknown, word?: string): DescriptDocument => {
    const d = doc([comp("a", ["layer-a"])]);
    d.sequenceScenes![0].timeline.superTau.taus = [makeTau({ text: "hello\n", duration: 1, mediaRefId: "ref-1", offset: asTrack(0) })];
    d.sequenceScenes![0].timeline.superTau.taus[0].id = "clip";
    d.mediaLibrary.mediaRefs.push({ id: "seq", audio: { trackSceneIds: ["cam"] }, voiceover: { metadata: { alignment: word === undefined ? [] : [{ word, startTime: 0, endTime: 0 }], alignmentSource: src } } } as never);
    return d;
  };
  const good = () => withSource([{ offset: 0, duration: 1, sceneId: "cam", tauId: "clip" }]);
  const lines = (d: DescriptDocument, loaded?: DescriptDocument) => lintForSave(d, loaded).filter((l) => l.startsWith("seq-alignment-source-schema"));
  const gone = () => withSource([{ offset: 0, duration: 1, sceneId: "cam", tauId: "gone" }]);
  it("is refused where the save makes it wrong, and let by where it was so already", () => {
    expect(lines(good())).toEqual([]);
    expect(lines(gone(), good())).toEqual([expect.stringContaining("unknown sceneId/tauId")]);
    expect(lines(gone(), gone())).toEqual([]);
  });
  it("missing beside words is refused; a new sequence not rolled up yet has none", () => {
    const bare = (word: string) => withSource([], word);
    expect(lines(bare("hello"), good())).toEqual([expect.stringContaining("missing/empty")]);
    expect(lines(bare(""), good())).toEqual([]);
  });
  it("wrong in one way does not let by another", () => {
    const both = withSource([{ offset: 0, duration: 1, sceneId: "cam", tauId: "gone" }, { index: 1, offset: 0, mediaRefId: "ref-1" }]);
    expect(lines(both, gone())).toEqual([expect.stringContaining("not native")]);
  });
});

describe("doc-duplicate-id, markers", () => {
  const marked = (compId: string, ...ids: string[]) => {
    const c = comp(compId, [`layer-${compId}`]);
    c.timeline.noAudioTrack!.components = ids.map((id, i) => ({ type: "markerComponent", id, tauAnchor: { tauId: c.timeline.superTau.taus[0].id, location: i }, sortTiebreaker: 0.001 * (i + 1) }) as never);
    return c;
  };
  it("finds two markers of one id, in one composition or two, as the app does", () => {
    for (const d of [doc([marked("a", "m1", "m1")]), doc([marked("a", "m1", "m2"), marked("b", "m1")])]) {
      expect(runRule(docDuplicateIdRule, d).map((i) => i.data)).toEqual([{ category: "marker", id: "m1", occurrences: 2 }]);
      expect(appProblems(d).map((p) => p.key)).toContain("shared id:m1");
    }
  });
  it("is quiet when each marker has its own", () => {
    expect(runRule(docDuplicateIdRule, doc([marked("a", "m1", "m2"), marked("b", "m3")]))).toEqual([]);
  });
});

describe("doc-duplicate-id, scenes", () => {
  it("flags two compositions, or a composition and a scene, sharing one id", () => {
    const d = doc([comp("same", ["l1"]), comp("same", ["l2"])]);
    d.sequenceScenes = [
      { id: "same", name: "cam", timeline: { id: "tl-cam", superTau: { id: "st-cam", taus: [] } } } as never,
    ];
    const issues = runRule(docDuplicateIdRule, d).filter((i) => i.data.category === "scene"); // the two have cards of one id too
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/compositions\[0\] "same" and compositions\[1\] "same" and sequenceScenes\[0\] "cam"/);
    expect(issues.every((i) => !i.fixable)).toBe(true);
  });

  it("is quiet when every composition, scene, transcript and media ref has its own id", () => {
    const d = doc([comp("a", ["l1"]), comp("b", ["l2"])]);
    d.mediaLibrary.mediaRefs = [{ id: "ref-1" } as never, { id: "ref-2" } as never];
    expect(runRule(docDuplicateIdRule, d)).toEqual([]);
  });
});

describe("doc-duplicate-id, every kind the app's table has", () => {
  it("finds each thing the app refuses to see twice, once, and says what it is", () => {
    const d = doc([comp("a", ["la"]), comp("b", ["lb"])]);
    (d.compositions[1].timeline.cards!.components[0] as { id: string }).id = "card-a";
    (d as { voices: object[] }).voices = [{ id: "v" }, { id: "v" }];
    d.mediaLibrary.mediaRefs.push({ id: "la" } as never); // a recording with a layer's id
    const issues = runRule(docDuplicateIdRule, d);
    expect(issues.map((i) => i.message.split(":")[0]).sort()).toEqual(["card id card-a appears 2×", "cardLayer and mediaReference id la appears 2×", "speaker id v appears 2×"]);
    expect(issues.every((i) => i.data.category === "other" && !i.fixable)).toBe(true);
    expect(appProblems(d).filter((p) => p.kind === "shared id").map((p) => p.id).sort()).toEqual(issues.map((i) => i.data.id).sort());
    expect(lintForSave(d, d), "old ones are the app's to refuse, and it did not").toEqual([]);
    expect(lintForSave(d, doc([comp("a", ["la"]), comp("b", ["lb"])]))).toHaveLength(3);
  });
  it("is quiet over timelines and tracks of components that share an id, as the app is", () => {
    const d = doc([comp("a", ["la"]), comp("b", ["lb"])]);
    d.compositions[1].timeline.id = "tl-a";
    d.compositions[1].timeline.pins!.id = "tl-a";
    expect(runRule(docDuplicateIdRule, d)).toEqual([]);
  });
});

describe("ProjectStore.save runs the gate", () => {
  const projectInfo = { id: "p1", name: "Fixture" } as never;

  beforeEach(() => {
    vi.mocked(editProjectInPlace).mockReset();
    vi.mocked(editProjectInPlace).mockResolvedValue({ newHeadRef: "h2", newServerIndex: 2 });
    vi.mocked(createBackup).mockReset();
  });

  async function loadWith(d: DescriptDocument) {
    vi.mocked(createBackup).mockResolvedValue({ doc: d, project: projectInfo, headRef: "h1", serverIndex: 1 });
    const store = new ProjectStore("fake-jwt");
    const { project } = await store.load("p1");
    return { store, project };
  }

  it("refuses to commit a document with duplicated card-layer ids", async () => {
    const { store, project } = await loadWith(doc([comp("a", ["layer-dup"]), comp("b", ["layer-dup"])]));
    project.doc.compositions[0].name = "renamed"; // some edit, so there is a delta to commit
    await expect(store.save("p1", project)).rejects.toThrow(
      /Validation failed: .*doc-duplicate-id: card layer id layer-dup/,
    );
    expect(editProjectInPlace).not.toHaveBeenCalled();
  });

  it("commits one with a shared effect id, old or new, and the editor's own check says nothing of it", async () => {
    const shared = () => {
      const d = doc([comp("a", ["layer-a"]), comp("b", ["layer-b"])]);
      (d.compositions[1].timeline.cards!.components[0] as CardBoundaryComponent).videoFades!.headTransitionEffect = effect("fx-a");
      return d;
    };
    expect(runRule(docDuplicateIdRule, shared()).map((i) => i.data.category)).toEqual(["effect"]);
    for (const loaded of [shared(), doc([comp("a", ["layer-a"]), comp("b", ["layer-b"])])]) {
      const { store, project } = await loadWith(loaded);
      project.doc.compositions[0].name = "renamed";
      (project.doc.compositions[1].timeline.cards!.components[0] as CardBoundaryComponent).videoFades!.headTransitionEffect = effect("fx-a");
      await store.save("p1", project);
    }
    expect(editProjectInPlace).toHaveBeenCalledTimes(2);
    const check = checker(); // what every save of the editor's waits for (cli/fst-save-check.ts)
    const plain = doc([comp("a", ["layer-a"]), comp("b", ["layer-b"])]);
    check({ doc: plain });
    expect(check({ id: 1, delta: diff(plain, shared()) })).toEqual({ id: 1, problems: [] });
  });

  it("commits a clean document", async () => {
    const { store, project } = await loadWith(doc([comp("a", ["layer-a"]), comp("b", ["layer-b"])]));
    project.doc.compositions[0].name = "renamed";
    await store.save("p1", project);
    expect(editProjectInPlace).toHaveBeenCalledTimes(1);
  });

  it("downgrades the gate to a warning under force", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { store, project } = await loadWith(doc([comp("a", ["layer-dup"]), comp("b", ["layer-dup"])]));
      project.doc.compositions[0].name = "renamed";
      await store.save("p1", project, { force: true });
      expect(editProjectInPlace).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join("\n")).toMatch(/doc-duplicate-id/);
    } finally {
      warn.mockRestore();
    }
  });
});
