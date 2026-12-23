/**
 * An episode walked through its life in memory, on a part of episode 125: an interview and a narration
 * full of retakes. The same laws hold after every step (`expectInStep` in episode-walk-harness.ts):
 * check passes, each reader of the composition gives what is heard, a pull changes nothing, apply plans
 * nothing. And a step leaves the clips it is not about byte for byte as they were.
 *
 * The steps carry on from each other: read them as one story, in order.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { draftModel } from "../lib/build/draft-model.js";
import { legalCut } from "../lib/episode/legal-cut.js";
import { inStep } from "../lib/episode/comp-plays.js";
import { wordKeys } from "../lib/word-key.js";
import {
  apply, build, clipSaying, cutClip, episode125, expectInStep, expectOthersSame, headings, openSeam, pull, pushTranscript, saidAt, sync,
  takeNarrationOut, tausOf, trimClip, withNarration, type Episode,
} from "./episode-walk-harness.js";

const swap = (ep: Episode, from: string, to: string): Episode => {
  if (ep.draft.split(from).length !== 2) throw new Error(`not once in the draft: ${from}`);
  return { ...ep, draft: ep.draft.replace(from, () => to) };
};
const without = (ep: Episode, start: string): Episode => {
  const block = ep.draft.split("\n\n").find((b) => b.startsWith(start));
  if (!block) throw new Error(`no line: ${start}`);
  return swap(ep, `${block}\n\n`, "");
};
const clip = (ep: Episode, words: string) => clipSaying(ep.doc, words).audioSegment;
const narration = (ep: Episode) => resolveProject(structuredClone(ep.doc)).sequences.find((s) => s.transcript.name === "Narration")!;
const changed = (before: Episode, after: Episode): Set<string> => {
  const now = new Map(tausOf(after.doc).map((t) => [t.id, JSON.stringify(t)]));
  return new Set(tausOf(before.doc).filter((t) => now.get(t.id) !== JSON.stringify(t)).map((t) => t.id));
};
const body = (ep: Episode) => tausOf(ep.doc).map((t) => [t.text.string.trim(), t.audioSegment?.mediaRefId, t.audioSegment?.offset, t.audioSegment?.duration]);

describe("an episode, from its first build to its last", () => {
  let ep: Episode, put: ReturnType<typeof takeNarrationOut>, textOnly: Episode;
  beforeAll(async () => {
    const { doc, sources, draft } = await episode125();
    put = takeNarrationOut(doc);
    ep = { doc, sources: { interviews: sources.interviews }, draft };
  });

  it("1. interview only: the narration goes in as text", async () => {
    ep = textOnly = await build(ep);
    const bare = draftModel(ep.draft).lines.filter((l) => l.kind !== "quote");
    expect(tausOf(ep.doc).filter((t) => !t.audioSegment)).toHaveLength(bare.flatMap((l) => l.pieces).length);
    await expectInStep(ep);
  });

  it("2. built again: the same", async () => {
    const again = await build(ep);
    expect(body(again)).toEqual(body(ep));
  });

  it("3. the narration recorded and built again: every line plays tape, the interview as before", async () => {
    const recorded = withNarration(ep, put);
    const before = await pull(recorded);
    expect(before.changes).toEqual([]);
    expect(before.waiting.length).toBeGreaterThan(10); // check says which lines still wait for their tape
    const interview = (e: Episode) => body(e).filter(([, ref]) => ref === e.doc.mediaLibrary.mediaRefs.find((r) => r.displayName === "Adam and Gwyn")!.id);
    ep = await build(recorded);
    expect(tausOf(ep.doc).filter((t) => !t.audioSegment)).toEqual([]);
    expect(interview(ep)).toEqual(interview(recorded));
    await expectInStep(ep);
  });

  it("3b. or applied, to a composition that cannot be built again: the text clips become their recording", async () => {
    const recorded = withNarration(textOnly, put);
    const { after } = await apply(recorded);
    expect(tausOf(after.doc).filter((t) => !t.audioSegment)).toEqual([]);
    expectOthersSame(recorded.doc, after.doc, new Set(tausOf(recorded.doc).filter((t) => !t.audioSegment).map((t) => t.id)));
    await expectInStep(after);
  });

  it("4a. a quote line cut from the draft and applied", async () => {
    const edited = without(ep, "> Gwyn: I have to be clear that Workday");
    const gone = clipSaying(ep.doc, "I have to be clear that Workday").id;
    const { after } = await apply(edited);
    expectOthersSame(ep.doc, after.doc, new Set([gone]));
    expect(tausOf(after.doc).some((t) => t.id === gone)).toBe(false);
    await expectInStep((ep = after));
  });

  it("4b. a line trimmed, one brought back", async () => {
    const trimmed = swap(ep, " You get one shot.", "");
    const { after } = await apply(trimmed);
    expect(changed(ep, after).size).toBe(1);
    await expectInStep(after);
    const back = swap(after, "Like this is your life.", "Like this is your life. You get one shot.");
    const r = await apply(back);
    expect(r.plan.asPush.restores).toHaveLength(1); // an interview's words coming back are asked about
    await expectInStep((ep = r.after));
  });

  it("4c. a new narration paragraph, under a heading, from a take nothing played", async () => {
    const line = "But yeah, I'm starting this new job at Temporal and I'm excited";
    const { after, plan } = await apply(swap(ep, "# Outro\n", `# Outro\n\n${line} {@3081.24}\n`));
    expect(plan.asPush.restores).toEqual([]);
    expectOthersSame(ep.doc, after.doc);
    expect(clip(after, line)!.offset).toBeCloseTo(3081, 0);
    await expectInStep((ep = after));
  });

  it("4d. a narration line pinned to another take", async () => {
    const line = "There's no editing stage. Failure counts as done.";
    const [first] = saidAt(narration(ep), line, 2300);
    const was = clip(ep, line)!.offset;
    const { after, plan } = await apply(swap(ep, `${line} Banish`, `${line} {@${first.toFixed(1)}}\n\nBanish`));
    expect(plan.asPush.retakes).toHaveLength(1);
    expect(was).toBeGreaterThan(2309);
    expect(clip(after, line)!.offset).toBeLessThan(first);
    expectOthersSame(ep.doc, after.doc, changed(ep, after));
    expect(changed(ep, after).size).toBe(1);
    await expectInStep((ep = after));
  });

  it("4e. a heading reworded", async () => {
    const { after } = await apply(swap(ep, "# Done Is the Engine of More", "# Done Is Better"));
    expectOthersSame(ep.doc, after.doc);
    expect(headings(after.draft)).toContain("Done Is Better");
    await expectInStep((ep = after));
  });

  const byEar = async (edited: Episode, differs = true): Promise<void> => {
    const p = await pull(edited);
    expect(p.draft !== edited.draft).toBe(differs);
    ep = { ...edited, draft: p.draft };
    await expectInStep(ep);
  };

  it("5a. a clip trimmed by ear, and one of the narration's: the draft follows, apply has nothing to do", async () => {
    await byEar(trimClip(ep, "When lunchtime came, I would look around", 15));
    await byEar(trimClip(ep, "I still think computers are easier to talk to", 9));
  });

  it("5b. a clip cut by ear, and one of the narration's", async () => {
    await byEar(cutClip(ep, "So this Cult of Done thing"));
    await byEar(cutClip(ep, "I don't always ask for help"));
  });

  it("5c. a seam spread: the sequence's time moves; sync carries the word its roll-up finds into the draft", async () => {
    const at = clip(ep, "When lunchtime came")!.offset;
    const tape = narration(ep).mediaRef.id;
    const narrated = (e: Episode) => JSON.stringify(tausOf(e.doc).filter((t) => t.audioSegment?.mediaRefId === tape));
    const spread = sync(openSeam(ep, at));
    expect(narrated(spread)).toBe(narrated(ep));
    expect(clip(spread, "When lunchtime came")!.offset).toBeCloseTo(at + 1, 3);
    // the app's own text of the sequence lacked an "And" that the tracks have: sync put it in the draft
    expect([ep.draft, spread.draft].map((d) => d.includes("talk to me. And the whole goal"))).toEqual([false, true]);
    await byEar(spread, false);
  });

  it("6. words fixed in each transcript and pushed to its sequence: draft and composition both follow", async () => {
    for (const [source, from, to] of [
      [ep.sources.interviews[0], "I'm furious with him", "I'm livid with him"],
      [ep.sources.narration!, "a couple sentences typed into Teams", "a couple sentences typed into Slack"],
    ] as const) {
      const text = source.transcript.includes(from) ? from : from.replace("I'm", "I was");
      expect(source.transcript).toContain(text);
      const pushed = pushTranscript(ep, source, source.transcript.replaceAll(text, to));
      expect(inStep(await pull({ ...pushed, sources: sync(pushed).sources }))).toBe(false); // the draft has the old word until it is synced
      ep = sync(pushed);
      expect(wordKeys(ep.draft).join(" ")).toContain(wordKeys(to).join(" "));
      await expectInStep(ep);
    }
  });

  it("7. built from the final draft: the same words, on the same takes", async () => {
    const rebuilt = await build(ep);
    const said = (e: Episode) => tausOf(e.doc).flatMap((t) => wordKeys(t.text.string));
    expect(said(rebuilt)).toEqual(said(ep));
    await expectInStep(rebuilt);
  });

  it("the draft it ends with is a clean cut by the episode-format tool [needs uv]", () => {
    expect(legalCut(ep.draft, ep.sources)).toMatchObject({ ok: true });
  });
});
