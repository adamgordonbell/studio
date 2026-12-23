/**
 * checked-clips.test.ts — `tau-text-drift` and `validateDrift` check the text of the clips the
 * Descript app checks (lib/checked-clips.ts), in every kind of scene, and no others.
 */
import { repairEdits } from "../lib/lint/repairs.js";
import { describe, expect, it } from "vitest";
import { appProblems } from "../lib/app-validate.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { makeTau, resolveProject, storeWords } from "../lib/doc-helpers.js";
import { runRule } from "../lib/lint/index.js";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift.js";
import { validateDrift } from "../lib/validate-drift.js";
import type { DescriptDocument, MediaRef, Tau } from "../lib/types.js";
import { tierEdit } from "./ui-edit-slice.js";

type Scene = { id: string; name?: string; timeline: { superTau: { taus: Tau[] } } };
type Plant = { layer: "compositions" | "transcripts" | "sequenceScenes" | "pinScenes" | "restorableScenes"; clip: (t: Tau, doc: DescriptDocument) => void };

/** The clip cites a copy of its media changed by `f`. */
const media = (f: (r: MediaRef) => void) => (t: Tau, doc: DescriptDocument) => {
  const ref = structuredClone(doc.mediaLibrary.mediaRefs.find((r) => r.id === t.audioSegment!.mediaRefId)!);
  ref.id = `${ref.id}-copy` as typeof ref.id;
  f(ref);
  doc.mediaLibrary.mediaRefs.push(ref);
  t.audioSegment!.mediaRefId = ref.id;
};
const plain = () => {};

const PLANTS: Record<string, Plant> = {
  "a composition clip": { layer: "compositions", clip: plain },
  "a struck composition clip": { layer: "compositions", clip: (t) => void (t.isBlocked = true) },
  "a clip marked as a script clip": { layer: "compositions", clip: (t) => void (t.isScriptClip = true) },
  "a clip whose alignment is ignored": { layer: "compositions", clip: (t) => void (t.ignoreAlignment = true) },
  "a clip with its sound off": { layer: "compositions", clip: (t) => void (t.audioSegment!.channels = "video") },
  "a freeze frame": { layer: "compositions", clip: (t) => void Object.assign(t.audioSegment!, { isFreezeFrame: true }) },
  "a clip of generated speech": { layer: "compositions", clip: media((r) => (r.source = "overdub")) },
  "a clip still being generated": { layer: "compositions", clip: (t) => void Object.assign(t, { overdubInfo: { state: "pending" } }) },
  "a clip of media with no words": { layer: "compositions", clip: media((r) => storeWords(r.voiceover!.metadata!, { alignment: [] })) },
  "a clip of media with no transcript": { layer: "compositions", clip: media((r) => delete r.voiceover) },
  "a struck track clip": { layer: "sequenceScenes", clip: (t) => void (t.isBlocked = true) },
  "a transcript clip": { layer: "transcripts", clip: plain },
  "a pinned layer's clip": { layer: "pinScenes", clip: plain },
  "a restorable scene's clip": { layer: "restorableScenes", clip: plain },
};

function planted({ layer, clip }: Plant): { doc: DescriptDocument; id: string } {
  const doc = structuredClone(applyEdits(tierEdit(), []).doc);
  const lists = doc as unknown as Record<string, Scene[]>;
  let tau: Tau;
  if (layer === "pinScenes" || layer === "restorableScenes") {
    const from = (doc.compositions as unknown as Scene[])[0].timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId)!.audioSegment!;
    tau = makeTau({ text: "", offset: from.offset, duration: from.duration, mediaRefId: from.mediaRefId });
    (lists[layer] ??= []).push({ id: "planted-scene", type: layer === "pinScenes" ? "pin" : "restorable", timeline: { superTau: { taus: [tau] } } } as Scene);
  } else {
    tau = lists[layer].flatMap((s) => s.timeline.superTau.taus).find((t) => t.audioSegment?.mediaRefId && t.text.string.split(/\s+/).length > 4)!;
  }
  tau.text.string = "not these words\n";
  clip(tau, doc);
  return { doc, id: tau.id };
}

const app = (doc: DescriptDocument, id: string) => appProblems(doc).some((p) => p.kind === "text" && p.id === id);
const lint = (doc: DescriptDocument, id: string) => runRule(tauTextDriftRule, doc).some((i) => i.data.tauId === id);
const drift = (doc: DescriptDocument, id: string) => validateDrift(resolveProject(doc)).some((e) => e.includes(` tau ${id.substring(0, 8)}:`));

describe("text that is not the clip's words", () => {
  it.each(Object.keys(PLANTS))("%s: reported when the app would refuse it, and only then", (name) => {
    const { doc, id } = planted(PLANTS[name]);
    const refused = app(doc, id);
    expect({ lint: lint(doc, id), validateDrift: drift(doc, id) }).toEqual({ lint: refused, validateDrift: refused });
  });

  it("the cases cover both answers", () => {
    const answers = Object.values(PLANTS).map((p) => { const { doc, id } = planted(p); return app(doc, id); });
    expect(answers.filter(Boolean).length).toBeGreaterThan(5);
    expect(answers.filter((a) => !a).length).toBeGreaterThan(3);
  });
});

describe("the tau-text-drift fix", () => {
  it("writes a struck track clip's words back and leaves it struck", () => {
    const { doc, id } = planted({ layer: "sequenceScenes", clip: (t) => { t.isBlocked = true; t.text.string = "\n"; } });
    const p = resolveProject(doc);
    const issues = runRule(tauTextDriftRule, doc).filter((i) => i.data.tauId === id);
    expect(issues.map((i) => i.fixable)).toEqual([true]);
    const { offset, duration } = p.doc.sequenceScenes!.flatMap((s) => s.timeline.superTau.taus).find((t) => t.id === id)!.audioSegment!;
    const after = applyEdits(p, repairEdits(tauTextDriftRule, p, issues)).doc;
    const back = after.sequenceScenes!.flatMap((s) => s.timeline.superTau.taus).filter((t) => t.audioSegment?.offset === offset && t.audioSegment.duration === duration);
    expect(back.map((t) => [t.isBlocked, t.text.string.trim().length > 0, lint(after, t.id)])).toEqual([[true, true, false]]);
  });
});
