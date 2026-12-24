/**
 * What a whole narrated composition plays, as one stream of (source, words): two real episodes. 112
 * plays its narration through a sequence, with four stray clips; 116 plays the narrator's recordings
 * directly. Nothing heard is left out of the stream without being listed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { draftModel } from "../lib/build/draft-model.js";
import { legalCut } from "../lib/episode/legal-cut.js";
import type * as Takes from "../lib/episode/takes.js";
import { pullBare } from "../lib/comp-roundtrip/pull-bare.js";
import { pullComp } from "../lib/comp-roundtrip/pull.js";
import { isActiveAudioTau } from "../lib/coordinate-clock.js";
import { inStep, pullComposition } from "../lib/episode/comp-plays.js";
import { isApart, isHeard, playsOf } from "../lib/episode/plays.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import type { Source, Sources } from "../lib/episode/sources.js";
import { readTape } from "../lib/episode/tape.js";
import { wordKeys } from "../lib/word-key.js";
import { backupProject, FIXTURES } from "./fixture-docs.js";
import { project as whole, sharedAsync } from "./shared-docs.js";

// each draft a pull gives `closeJoins`, and what comes back
const closing = vi.hoisted(() => [] as { given: string; made: string; closed: { before: string; after: string }[] }[]);
vi.mock("../lib/episode/takes.js", async (orig) => {
  const takes = await orig<typeof Takes>();
  const closeJoins: typeof takes.closeJoins = async (...args) => {
    const r = await takes.closeJoins(...args);
    closing.push({ given: args[1], made: r.draft, closed: r.closed });
    return r;
  };
  return { ...takes, closeJoins };
});

describe.each([
  { fixture: "112/112.debackup", comp: "draft2", interview: "adam-90p and john-90p", narration: "narration_mono_32bit-esv2-60p-bg-10p sequence", apart: { "no source": 4 }, spaces: [5, 50] },
  { fixture: "116/116.debackup", comp: "draft1", interview: "Matt and Adam", narration: "Microphone sequence", apart: { recording: 95, "no source": 6 }, spaces: [5, 80] },
])("$fixture", { timeout: 60_000 }, ({ fixture, comp, interview, narration, apart, spaces }) => {
  it("every word heard is a source's, or is listed with why it is not", async () => {
    const project = await sharedAsync(fixture, () => backupProject(fixture), whole); // read, never changed: the guard fails the file otherwise
    const { doc } = project;
    const at = (s: Omit<Source, "transcript">): Source => ({ ...s, transcript: sourceMarkdown(doc, s) });
    const sources: Sources<string> = [at({ sequence: interview }), at({ sequence: narration, unlabelled: true })];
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
    const first = await pullComposition(doc, sources, comp, markdown);
    const again = await pullComposition(doc, sources, comp, first.draft);
    expect(again.draft).toBe(first.draft);
    expect(again.unpinned).toEqual([]);
    expect(inStep(again)).toBe(true);
  });

  it("a pull into its draft, and into none: only joins become spaces, every line keeps its words, and a second pull leaves them", async () => {
    const { doc } = await sharedAsync(fixture, () => backupProject(fixture), whole);
    const at = (s: Omit<Source, "transcript">): Source => ({ ...s, transcript: sourceMarkdown(doc, s) });
    const sources: Sources<string> = [at({ sequence: interview }), at({ sequence: narration, unlabelled: true })];
    const own = readFileSync(join(FIXTURES, fixture.slice(0, 3), "draft4.md"), "utf8");
    const lines = (md: string) => draftModel(md).lines.map((l) => [l.first, l.last, l.speaker, l.pieces.flatMap((p) => p.words.map((w) => w.norm)).join(" ")]);
    for (const [i, draft] of [own, ""].entries()) {
      closing.length = 0;
      const p = await pullComposition(doc, sources, comp, draft), [{ given, made, closed }] = closing;
      expect(p.draft).toBe(made);
      expect(lines(made)).toEqual(lines(given));
      expect(made.replaceAll(" ... ", " ")).toBe(given.replaceAll(" ... ", " "));
      expect(closed.length).toBe(spaces[i]);
      if (process.env.JOINS_SAY) process.stderr.write(closed.map((c) => `${fixture} ${i ? "none" : "own"} line ${made.split("\n").findIndex((l) => l.includes(c.after)) + 1}: ${c.before}\n`).join(""));
      expect(legalCut(made, sources, p.saidInDraft).bad).toEqual(legalCut(given, sources, p.saidInDraft).bad);
      const again = (await pullComposition(doc, sources, comp, made)).draft;
      for (const c of closed) expect(again).toContain(c.after);
    }
  });
});
