/**
 * Pinned layers and the operations on whole compositions: a copy plays layers of its own, a delete
 * takes the layers nothing else plays, and a doubled clip id is found in a layer too.
 */
import { asRef } from "../lib/clock-types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ load: vi.fn(), gate: vi.fn(), preexisting: vi.fn(), save: vi.fn(), loaded: vi.fn(), discard: vi.fn() }));
const returnGate = vi.hoisted(() => vi.fn());
vi.mock("../lib/store/project-store.js", async (orig) => ({ ...(await orig<typeof import("../lib/store/project-store.js")>()), ProjectStore: function ProjectStore() { return store; } }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: returnGate }));
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });

import { remintDuplicateTauIds } from "../lib/duplicate-clip-ids.js";
import { appWouldReject } from "../lib/app-validate.js";
import { ALL_SCENES, documentScenes } from "../lib/doc-scenes.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { saveFindings } from "../lib/store/project-store.js";
import type { DescriptDocument, PinComponent, ResolvedProject } from "../lib/types.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { tierEdit } from "./ui-edit-slice.js";
import { ourCommands } from "./our-files.js";

const compNamed = (doc: DescriptDocument, name: string) => doc.compositions.find((c) => c.name === name)!;
const pinsOf = (doc: DescriptDocument, name: string) => (compNamed(doc, name).timeline.pins?.components ?? []) as PinComponent[];
const copy = (p: ResolvedProject, share = false) => applyEdits(p, [{ type: "copyComposition", sourceCompositionName: COMP, newName: "copy" }], share ? { share } : undefined);
const drop = (p: ResolvedProject, compositionName: string, share = false) => applyEdits(p, [{ type: "deleteComposition", compositionName }], share ? { share } : undefined);

/** The fixture with one layer, which itself has a card and a layer that ends at that card. */
function pinned(): ResolvedProject {
  const p = tierEdit();
  const comp = compNamed(p.doc, COMP);
  const { doc } = applyEdits(p, [{ type: "addAudioPin", compositionId: comp.id, anchorTauId: comp.timeline.superTau.taus[0].id, mediaRefId: p.tracks[0].mediaRef.id, offset: asRef(1), duration: 2 }]);
  const outer = doc.pinScenes![0];
  const inner = structuredClone(outer);
  inner.id = "inner";
  inner.name = "inner layer";
  inner.timeline.id = "inner-timeline";
  inner.timeline.superTau.id = "inner-super";
  inner.timeline.superTau.taus[0].id = "inner-tau";
  const anchor = { tauAnchor: { tauId: outer.timeline.superTau.taus[0].id, location: 0 }, offsetFromBaseTime: 0, offsetFromAnchor: 0, sortTiebreaker: 1 };
  outer.timeline.cards!.components = [{ type: "cardBoundaryComponent", id: "inner-card", layers: [], ...anchor }] as never;
  outer.timeline.pins!.components = [{ type: "sceneComponent", id: "inner-pin", sceneId: "inner", endAnchor: { type: "cardBoundary", cardBoundaryId: "inner-card" }, ...anchor }] as never;
  doc.pinScenes!.push(inner);
  expect(appWouldReject(doc)).toEqual([]);
  return resolveProject(doc);
}

/** Every id a scene's own objects carry. */
function idsIn(node: unknown, out = new Set<string>()): Set<string> {
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "id" && typeof v === "string" && !v.startsWith("temp:")) out.add(v);
      else idsIn(v, out);
    }
  }
  return out;
}

describe.each([["cloned", false], ["shared", true]])("copyComposition (%s document)", (_, share) => {
  it("the copy plays its own layers, down through a layer in a layer", () => {
    const before = pinned();
    const was = structuredClone(before.doc);
    const { doc } = copy(before, share);
    expect(doc.pinScenes).toHaveLength(4);
    expect(doc.pinScenes!.slice(0, 2)).toEqual(was.pinScenes);
    expect(compNamed(doc, COMP)).toEqual(compNamed(was, COMP));
    const [pin] = pinsOf(doc, "copy");
    const outer = doc.pinScenes!.slice(2).find((s) => s.id === pin.sceneId)!;
    expect(outer.name).toBe(was.pinScenes![0].name);
    const [innerPin] = outer.timeline.pins!.components as PinComponent[];
    expect(doc.pinScenes!.slice(2).find((s) => s.id === innerPin.sceneId)!.name).toBe("inner layer");
    expect(innerPin.endAnchor).toEqual({ type: "cardBoundary", cardBoundaryId: (outer.timeline.cards!.components[0] as { id: string }).id });
    expect(innerPin.tauAnchor.tauId).toBe(outer.timeline.superTau.taus[0].id);
    // no object of the copied layers has an id of the original's
    const old = idsIn(was.pinScenes);
    expect([...idsIn(doc.pinScenes!.slice(2))].filter((id) => old.has(id))).toEqual([]);
    expect(appWouldReject(doc)).toEqual([]);
    expect(saveFindings(was, doc)).toEqual([]);
  });

  it("the layer order names the copy's pins", () => {
    const p = pinned();
    (compNamed(p.doc, COMP).timeline as { layerOrder?: string[] }).layerOrder = ["script", pinsOf(p.doc, COMP)[0].id];
    const { doc } = copy(p, share);
    expect((compNamed(doc, "copy").timeline as { layerOrder?: string[] }).layerOrder).toEqual(["script", pinsOf(doc, "copy")[0].id]);
    expect(appWouldReject(doc)).toEqual([]);
  });
});

describe.each([["cloned", false], ["shared", true]])("deleteComposition (%s document)", (_, share) => {
  it("takes the layers with it, and leaves a copy's alone", () => {
    const both = resolveProject(copy(pinned()).doc);
    const kept = both.doc.pinScenes!.slice(2).map((s) => s.id);
    const { doc } = drop(both, COMP, share);
    expect(doc.pinScenes!.map((s) => s.id)).toEqual(kept);
    expect(drop(resolveProject(structuredClone(doc)), "copy", share).doc.pinScenes).toEqual([]);
    expect(appWouldReject(doc)).toEqual([]);
  });

  it("leaves a layer another composition plays, and what that layer plays", () => {
    const p = copy(pinned());
    // as copies were made until now: both play the original's scene
    pinsOf(p.doc, "copy")[0].sceneId = pinsOf(p.doc, COMP)[0].sceneId;
    p.doc.pinScenes = p.doc.pinScenes!.slice(0, 2);
    const { doc } = drop(resolveProject(p.doc), COMP, share);
    expect(doc.pinScenes).toHaveLength(2);
    expect(appWouldReject(doc)).toEqual([]);
  });

  it("drops the entry from a folder inside a folder", () => {
    const p = resolveProject(structuredClone(tierEdit().doc));
    const id = compNamed(p.doc, COMP).id;
    const root = p.doc.rootCompositionFolder as unknown as { items: { id: string; type: string }[] };
    const entry = root.items.find((x) => x.id === id) ?? { id, type: "composition" };
    root.items = [...root.items.filter((x) => x.id !== id), { id: "f", type: "folder", name: "f", items: [entry] } as never];
    const { doc } = drop(p, COMP, share);
    expect(JSON.stringify(doc.rootCompositionFolder)).not.toContain(id);
  });
});

describe("a clip id used twice, once in a pinned layer", () => {
  it("the save gate refuses it", () => {
    const { doc } = pinned();
    const edited = structuredClone(doc);
    edited.pinScenes![1].timeline.superTau.taus[0].id = compNamed(edited, COMP).timeline.superTau.taus[0].id;
    expect(saveFindings(doc, edited)).toContainEqual(expect.stringMatching(/^doc-duplicate-id: tau id .*pinned layer "inner layer"/));
  });

  it("fix-dup-tau-ids gives the layer's clip an id of its own, and its anchors follow", () => {
    const { doc } = pinned();
    const first = compNamed(doc, COMP).timeline.superTau.taus[0].id;
    const outer = doc.pinScenes![0];
    outer.timeline.superTau.taus[0].id = first;
    for (const c of [...outer.timeline.cards!.components, ...outer.timeline.pins!.components] as PinComponent[]) c.tauAnchor.tauId = first;
    const renames = remintDuplicateTauIds(doc);
    expect(renames).toMatchObject([{ old: first, where: expect.stringMatching(/^pinned layer .* \(first copy at composition/) }]);
    expect(compNamed(doc, COMP).timeline.superTau.taus[0].id).toBe(first);
    expect((outer.timeline.pins!.components[0] as PinComponent).tauAnchor.tauId).toBe(outer.timeline.superTau.taus[0].id);
    expect(appWouldReject(doc)).toEqual([]);
    const ids = documentScenes(doc, ALL_SCENES).flatMap(({ scene }) => scene.timeline.superTau.taus.map((t) => t.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("twice in one scene: the anchors stay on the first", () => {
    const { doc } = pinned();
    const comp = compNamed(doc, COMP);
    const [a, b] = comp.timeline.superTau.taus;
    b.id = a.id;
    remintDuplicateTauIds(doc);
    expect(b.id).not.toBe(a.id);
    expect(pinsOf(doc, COMP)[0].tauAnchor.tauId).toBe(a.id);
  });
});

describe("delete-composition", () => {
  const argv = process.argv;
  let printed: string[];
  let exits: unknown[];
  const out = () => printed.join("\n");
  const id = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    printed = [];
    exits = [];
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
    vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
      exits.push(code);
      if (exits.length === 1) throw new Error("ended");
    }) as never);
    for (const f of [...Object.values(store), returnGate]) f.mockReset();
    returnGate.mockResolvedValue({ reset: false });
    store.load.mockResolvedValue({ project: pinned(), projectInfo: { name: "fixture" } });
    store.preexisting.mockReturnValue([]);
    store.gate.mockReturnValue([]);
  });
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
  });

  const file = ourCommands("cli/delete-composition.ts");
  async function run(...args: string[]) {
    process.argv = ["node", file.path("delete-composition"), id, ...args];
    await file.load("delete-composition");
    await vi.waitFor(() => expect(exits.length > 0 || /dry run:|Deleted "/.test(out())).toBe(true), { timeout: 30_000 });
  }

  it("--dry-run lists what goes, layers included, and saves nothing", async () => {
    await run(COMP, "--dry-run");
    expect(out()).toMatch(/clip\(s\)[\s\S]*1 pinned layer\(s\)[\s\S]*"inner layer" \(inner\), played by nothing else[\s\S]*dry run: nothing saved/);
    expect(returnGate).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p" }), expect.objectContaining({ dryRun: true }));
    expect(store.save).not.toHaveBeenCalled();
    expect(exits).toEqual([]);
  });

  it.each([["a part of the name", "fixture-orig", `${COMP}-orig`], ["another case", COMP.toUpperCase(), COMP]])("%s deletes nothing without --yes", async (_, typed, name) => {
    await run(typed);
    expect(out()).toContain(`"${typed}" is not the exact name: it matched "${name}"`);
    expect(returnGate).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p" }), expect.objectContaining({ dryRun: true })); // writes no reset either
    expect(store.save).not.toHaveBeenCalled();
    expect(exits[0]).toBe(1);
  });

  it("--yes confirms it; the exact name needs none", async () => {
    await run(COMP.toUpperCase(), "--yes");
    expect(store.save).toHaveBeenCalledOnce();
    expect((store.save.mock.calls[0][1] as ResolvedProject).doc.pinScenes).toEqual([]);
  });

  it("the exact name deletes", async () => {
    await run(COMP);
    expect(store.save).toHaveBeenCalledOnce();
    expect(exits).toEqual([]);
  });
});
