/**
 * What a whole narrated composition plays, as one stream of (source, words): two real episodes. 112
 * plays its narration through a sequence, with four stray clips; 116 plays the narrator's recordings
 * directly. Nothing heard is left out of the stream without being listed.
 */
import { describe, expect, it } from "vitest";
import { pullBare } from "../lib/comp-roundtrip/pull-bare.js";
import { pullComp } from "../lib/comp-roundtrip/pull.js";
import { isActiveAudioTau } from "../lib/coordinate-clock.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { inStep, pullComposition } from "../lib/episode/comp-plays.js";
import { isApart, isHeard, playsOf } from "../lib/episode/plays.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import type { Source, Sources } from "../lib/episode/sources.js";
import { readTape } from "../lib/episode/tape.js";
import { wordKeys } from "../lib/word-key.js";
import { backupDoc } from "./fixture-docs.js";

describe.each([
  { fixture: "112/112.debackup", comp: "draft2", interview: "adam-90p and john-90p", narration: "narration_mono_32bit-esv2-60p-bg-10p sequence", apart: { "no source": 4 } },
  { fixture: "116/116.debackup", comp: "draft1", interview: "Matt and Adam", narration: "Microphone sequence", apart: { recording: 95, "no source": 6 } },
])("$fixture", { timeout: 60_000 }, ({ fixture, comp, interview, narration, apart }) => {
  it("every word heard is a source's, or is listed with why it is not", async () => {
    const doc = await backupDoc(fixture);
    const at = (s: Omit<Source, "transcript">): Source => ({ ...s, transcript: sourceMarkdown(structuredClone(doc), s) });
    const sources: Sources<string> = { interviews: [at({ role: "interview", sequence: interview })], narration: at({ role: "narration", sequence: narration }) };
    const project = resolveProject(structuredClone(doc));
    const tape = readTape(project, sources);
    const taus = project.compositions.find((c) => c.composition.name === comp)?.taus ?? [];
    const plays = playsOf(project, taus, tape);
    const heard = plays.filter((p) => !isApart(p) || isHeard(p)).flatMap((p) => (isApart(p) ? wordKeys(p.text) : p.toks.map((t) => tape.toks[t].norm)));
    expect(heard).toEqual(taus.filter(isActiveAudioTau).flatMap((t) => wordKeys(t.text.string)));
    const why: Record<string, number> = {};
    for (const p of plays) if (isApart(p) && isHeard(p)) why[p.why] = (why[p.why] ?? 0) + 1;
    expect(why).toEqual(apart);

    // and a draft written from what it plays is in step after one pull
    const { markdown } = await pullBare(project, pullComp(project, comp), sources);
    const first = await pullComposition(structuredClone(doc), sources, comp, markdown);
    const again = await pullComposition(structuredClone(doc), sources, comp, first.draft);
    expect(again.draft).toBe(first.draft);
    expect(again.unpinned).toEqual([]);
    expect(inStep(again)).toBe(true);
  });
});
