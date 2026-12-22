/**
 * cut-sound-plan.test.ts — `descript cut-sound plan` on the ui-edit fixture (lib/cut-sound-plan.ts).
 *
 * The fixture as shipped has two cuts through the other speaker's "Yeah", each with a spread; with
 * the bleed copies (test/ui-edit-bleed.ts) one of them becomes a mute. A third case trims a clip's
 * end into the middle of its own word ("going" of "what's going on"), through edit-comp's own
 * trim, so the text follows; a start inside "Sedol" moves out to the dip before it, and deeper in
 * no move keeps the words: the plan lists every clean cut point to the sentence ends. The draft-line helpers are pure.
 *
 * Runs on the fixture's own audio (test/fixtures/ui-edit/audio, DVC) and labels; skipped without it.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync } from "fs";
import { gunzipSync } from "zlib";
import os from "os";
import path from "path";
import { UI_EDIT_FIXTURE, withBleeds } from "./ui-edit-bleed.js";
import type { DescriptDocument } from "../lib/types.js";
import { draftLineDiff, findDraftEdge, mechanicalEdits, type CutSoundPlanRow } from "../lib/cut-sound-plan.js";

const AUDIO = path.join(path.dirname(UI_EDIT_FIXTURE), "audio");
const LABELS = path.join(path.dirname(UI_EDIT_FIXTURE), "labels");
const COMP = "ui-edit-fixture";
const original = (): DescriptDocument => JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString());

describe.skipIf(!existsSync(AUDIO))("cut-sound plan on the ui-edit fixture", () => {
  let plan: (doc: DescriptDocument) => Promise<CutSoundPlanRow[]>;
  let trimmed: (doc: DescriptDocument, idx: number, edge: "start" | "end", to: number) => Promise<DescriptDocument>;
  beforeAll(async () => {
    process.env.STUDIO_AUDIO_CACHE ??= path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
    const { resolveProject } = await import("../lib/doc-helpers.js");
    const { resolveTrackEnergyAsync } = await import("../lib/audio/resolve-energy.js");
    const { runRule } = await import("../lib/lint/inputs.js");
    const { tauCutSoundRule } = await import("../lib/lint/rules/tau-cut-sound.js");
    const { sceneClocks } = await import("../lib/audio/track-clock.js");
    const { readTrackLabelsByName } = await import("../lib/labels.js");
    const { planCutSounds } = await import("../lib/cut-sound-plan.js");
    const { planCompEdits, applyCompEditPlan } = await import("../lib/comp-edits.js");
    const fetcher = async (guid: string) => {
      for (const ext of ["flac", "wav"]) if (existsSync(path.join(AUDIO, `${guid}.${ext}`))) return path.join(AUDIO, `${guid}.${ext}`);
      throw new Error(`no audio for ${guid}`);
    };
    plan = async (doc) => {
      const project = resolveProject(doc);
      const tracks = await resolveTrackEnergyAsync(project, { fetcher });
      const issues = runRule(tauCutSoundRule, doc, { tracks, labelsDir: LABELS });
      return planCutSounds({ project, compName: COMP, rows: issues.map((i) => i.data), clocks: sceneClocks(project), tiles: (n) => readTrackLabelsByName(project, n, LABELS) ?? [], energy: (n) => tracks.find((t) => t.name === n) });
    };
    trimmed = async (doc, idx, edge, to) => {
      const p = resolveProject(doc);
      return applyCompEditPlan(p, planCompEdits(p, COMP, [{ op: "trim", idx, edge, to }])).project.doc;
    };
  }, 120_000);

  it("as shipped: both cuts through the other speaker's word are spreads, with the panel's flag", async () => {
    const rows = await plan(original());
    expect(rows.map((r) => [r.speaker, r.category, r.step, r.flag])).toEqual([
      ["adam", "other-word", "spread", "--spread don-first"],
      ["don", "other-word", "spread", "--spread adam-first"],
    ]);
    expect(mechanicalEdits(rows)).toEqual([]); // a spread is no comp trim
  }, 120_000);

  it("with the bleed copies: adam's becomes a mute, and says why no spread fits", async () => {
    const rows = await plan(withBleeds(original()));
    const adam = rows.find((r) => r.speaker === "adam")!;
    expect([adam.step, adam.flag]).toEqual(["mute", "--mute adam"]);
    expect(adam.refused.some((r) => r.startsWith("spread: "))).toBe(true);
  }, 120_000);

  it("a clip end left on a sliver of the removed word: the rule's edge move, as an edit-comp trim", async () => {
    // clip 2 ends on "…what's going on?"; end it at 5724.96, past the middle of "going" (5724.89–5725.03):
    // edit-comp's trim carves "going" out of the text, so the sliver is the removed neighbour's
    const rows = await plan(await trimmed(original(), 2, "end", 5724.96));
    const r = rows.find((x) => x.idx === 2 && x.edge === "end")!;
    expect([r.category, r.step, r.context.sliced]).toEqual(["own-off-tile", "move-edge", { w: "going", kind: "word", keptWord: false }]);
    expect(mechanicalEdits(rows)).toEqual([r.edit]);
    expect(r.edit).toMatchObject({ op: "trim", idx: 2, edge: "end" });
    if (r.edit?.op === "trim") expect(r.edit.to).toBeCloseTo(5724.89, 2); // in to the end of "what's"
  }, 120_000);

  it("a clip start inside its own word, near the dip before it: the rule's move out to the trough keeps the word", async () => {
    // clip 3 plays "…Um, so Lee Sedol who's like he's the best…"; start it at 5728.2, inside "Sedol"
    // (5728.09–5728.39): nothing is quiet within reach, but the level dips between "Lee" and "Sedol"
    const rows = await plan(await trimmed(original(), 3, "start", 5728.2));
    const r = rows.find((x) => x.idx === 3 && x.edge === "start")!;
    expect([r.category, r.step]).toEqual(["own-off-tile", "move-edge"]);
    expect(r.why).toMatch(/^out to the trough .* dB under the word\)/);
    if (r.edit?.op === "trim") expect(r.edit.to).toBeLessThanOrEqual(5728.09); // "Sedol" plays whole
  }, 120_000);

  it("deeper inside the word, in running speech: every clean cut point out to the sentence end, smallest change first", async () => {
    // start at 5728.3: the move back to the dip before "Sedol" would put "Sedol" in the text, so no
    // text-neutral move; the options are word changes, none refused for the words they change
    const rows = await plan(await trimmed(original(), 3, "start", 5728.3));
    const r = rows.find((x) => x.idx === 3 && x.edge === "start")!;
    expect([r.category, r.step, r.edit]).toEqual(["own-off-tile", "draft", undefined]);
    expect(r.refused.some((x) => x.startsWith("no-quiet"))).toBe(true); // every edge move the rule tried, and why not
    const opts = r.options.map((o) => [o.kind, o.at, o.words.join(" ")]);
    // the smallest change: "Sedol" back, at the dip between "Lee" and "Sedol"; then the pauses
    expect(opts[0]).toEqual(["extend", "dip", "Sedol"]);
    expect(opts).toContainEqual(["drop", "pause", "who's like"]);
    expect(opts).toContainEqual(["extend", "pause", "so Lee Sedol"]);
    // ranked by the words changed
    const n = r.options.map((o) => o.words.length);
    expect(n).toEqual([...n].sort((a, b) => a - b));
    // the drop walk stops at the paragraph end after "this,"; the extend walk at the sentence end before "Um"
    expect(r.options.filter((o) => o.kind === "drop").at(-1)!.words.at(-1)).toBe("this");
    expect(r.options.filter((o) => o.kind === "extend").at(-1)!.words[0]).toBe("Um");
    for (const o of r.options) expect(o.edit).toMatchObject({ op: "trim", idx: 3, edge: "start" });
    expect(mechanicalEdits(rows)).toEqual([]); // a word change is the draft's, never in the edit-comp batch
  }, 120_000);
});

describe("the draft side", () => {
  const draft = ["## Part", "", "> adam: So I think, you", "", "> don: Yeah, right. It was fine.", ""].join("\n");
  const row = (edge: "start" | "end", kept: string[]) => ({ edge, context: { kept, removed: [], other: "quiet" } }) as Pick<CutSoundPlanRow, "edge" | "context">;
  const opt = (kind: "extend" | "drop" | "rejoin", words: string[]) => ({ kind, words, at: "pause" as const, pause: 0.3, to: 0, other: "quiet", edit: { op: "trim" as const, idx: 0, edge: "end" as const, to: 0 } });

  it("finds the one line holding the clip's edge words, and refuses two", () => {
    expect(findDraftEdge(draft, row("end", ["I", "think,", "you"]))).toMatchObject({ line: 3, at: 4 });
    const twice = draft + "> adam: and it was fine.\n";
    expect(findDraftEdge(twice, row("end", ["was", "fine."]))).toBeUndefined(); // on two lines
  });

  it("extend: the next words go in after the edge (end) or before it (start)", () => {
    expect(draftLineDiff(draft, row("end", ["I", "think,", "you"]), opt("extend", ["know"]))?.after).toBe("> adam: So I think, you know");
    expect(draftLineDiff(draft, row("start", ["Yeah,", "right."]), opt("extend", ["Um"]))?.after).toBe("> don: Um Yeah, right. It was fine.");
  });

  it("rejoin: the removed words go back in after the edge, as an extend does", () => {
    expect(draftLineDiff(draft, row("end", ["I", "think,", "you"]), opt("rejoin", ["know", "what"]))?.after).toBe("> adam: So I think, you know what");
  });

  it("drop: the fragment at the edge comes off", () => {
    expect(draftLineDiff(draft, row("end", ["So", "I", "think,", "you"]), opt("drop", ["you"]))?.after).toBe("> adam: So I think,");
    expect(draftLineDiff(draft, row("start", ["Yeah,", "right."]), opt("drop", ["Yeah"]))?.after).toBe("> don: right. It was fine.");
  });
});

describe("mechanicalEdits", () => {
  const p = (step: CutSoundPlanRow["step"], idx: number, edge: "start" | "end", to: number) => ({ step, idx, edge, edit: { op: "trim" as const, idx, edge, to } }) as CutSoundPlanRow;
  it("only the text-neutral edge moves by default, one per clip edge; seam closes with --seams", () => {
    const plan = [p("move-edge", 3, "end", 10), p("move-edge", 3, "end", 10.01), p("close-seam", 5, "start", 20), p("draft", 7, "end", 30)];
    expect(mechanicalEdits(plan)).toEqual([{ op: "trim", idx: 3, edge: "end", to: 10 }]);
    expect(mechanicalEdits(plan, { seams: true })).toEqual([
      { op: "trim", idx: 3, edge: "end", to: 10 },
      { op: "trim", idx: 5, edge: "start", to: 20 },
    ]);
  });
});
