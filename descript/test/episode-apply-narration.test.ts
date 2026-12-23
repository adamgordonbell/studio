/**
 * The owner's case: a composition with edits made by hand, which cannot be built again, gets a
 * narration recorded afterwards. Two bare paragraphs in the draft, `apply`, and they play.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { legalCut } from "../lib/episode/legal-cut.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { pinRepeats } from "../lib/episode/pin-repeats.js";
import { readTape } from "../lib/episode/tape.js";
import { apply, build, episode125, expectInStep, expectOthersSame, planOf, pull, takeNarrationOut, tausOf, type Episode } from "./episode-walk-harness.js";

const FRONT = "When she started, they did stand up and chat, just a couple sentences typed into Teams"; // said once, at 2359
const LATE = "But yeah, I'm starting this new job at Temporal and I'm excited"; // said once, at 3081
const END = "Gwyn gets it moved into a room, and they all do in-person updates"; // said at 2399 and, right after, at 2403

/** Built with no narration, then cut by hand: a clip trimmed, one struck, one quieter with a fade. */
async function handEdited(): Promise<{ ep: Episode; put: (ep: Episode) => Promise<Episode> }> {
  const { doc, sources, draft } = await episode125();
  const put = takeNarrationOut(doc);
  const noBare = draft.split("\n\n").filter((b) => /^(#|>|<!--)/.test(b)).join("\n\n") + "\n";
  const built = await build({ doc, sources: { interviews: sources.interviews }, draft: noBare });
  const [a, b, c, d] = tausOf(built.doc).filter((t) => t.audioSegment);
  a.audioSegment!.gain = 0.7;
  a.audioSegment!.audioFades = { fadeInDuration: 0.5 };
  b.isBlocked = true;
  c.audioSegment!.duration -= 1.5;
  d.audioSegment!.effects = [];
  // Descript writes the clip's text with its words
  const project = resolveProject(structuredClone(built.doc));
  const words = project.sequences[0].formattedWords.filter((w) => { const m = (w.startTime + w.endTime) / 2; return m >= c.audioSegment!.offset && m < c.audioSegment!.offset + c.audioSegment!.duration; });
  c.text.string = words.map((w) => w.formatted).join(" ") + "\n";
  const followed = await pull(built);
  return {
    ep: { ...built, draft: followed.draft },
    put: async (ep) => {
      const full = structuredClone(ep.doc);
      put(full);
      const source = { role: "narration" as const, sequence: "Narration" };
      return { ...ep, doc: full, sources: { ...ep.sources, narration: { ...source, transcript: sourceMarkdown(structuredClone(full), source) } } };
    },
  };
}

describe("narration recorded after the cut was finished by hand", () => {
  let start: Episode, withTape: Episode;
  beforeAll(async () => {
    const { ep, put } = await handEdited();
    start = ep;
    withTape = await put(ep);
  });
  const paragraphs = (ep: Episode, front: string, end: string): Episode => ({ ...ep, draft: ep.draft.replace("# Intro\n", `# Intro\n\n${front}\n`).trimEnd() + `\n\n${end}\n` });
  const narration = (ep: Episode) => tausOf(ep.doc).filter((t) => resolveProject(structuredClone(ep.doc)).sequences[1].mediaRef.id === t.audioSegment?.mediaRefId);

  it("starts in step, and adding the sequence alone changes nothing", async () => {
    await expectInStep(start);
    await expectInStep(withTape);
  });

  it("two bare paragraphs, one of them said twice: `descript pins` names its last take, their clips go in, and every other clip is untouched", async () => {
    const bare = paragraphs(withTape, FRONT, END);
    const { draft, pins } = await pinRepeats(readTape(resolveProject(structuredClone(bare.doc)), bare.sources), bare.draft);
    expect(pins).toMatchObject([{ text: END, takes: [{ start: expect.closeTo(2397.6, 0) }, { start: expect.closeTo(2402.7, 0) }] }]);
    const ep = { ...bare, draft };
    const { after, plan } = await apply(ep);
    expect(plan.asPush.added.map((a) => a.words.join(" "))).toEqual([FRONT, END]);
    expect(plan.asPush.restores).toEqual([]); // so nothing asks for --restore
    const [front, end] = narration(after);
    expect(front.audioSegment!.offset).toBeCloseTo(2358.8, 0);
    expect(end.audioSegment!.offset).toBeCloseTo(2402.7, 0);
    expect(front.audioSegment).toMatchObject({ gain: 1, speed: 1 });
    expect(tausOf(after.doc)[0].id).toBe(front.id);
    expect(tausOf(after.doc).at(-1)!.id).toBe(end.id);
    expectOthersSame(ep.doc, after.doc);
    await expectInStep(after);
  });

  it("the end's {@t} names the first take: that one goes in", async () => {
    const ep = paragraphs(withTape, FRONT, `${END} {@2398.0}`);
    const { after } = await apply(ep);
    const at = narration(after)[1].audioSegment!.offset;
    expect(at).toBeGreaterThan(2396);
    expect(at).toBeLessThan(2401);
    expectOthersSame(ep.doc, after.doc);
    await expectInStep(after);
  });

  it("with no {@t} it is the take closest to the line before, and the plan names both takes", async () => {
    const { after, plan } = await apply(paragraphs(withTape, FRONT, END));
    expect(plan.saidAgain).toMatchObject([{ text: END, takes: [{}, {}] }]);
    expect(narration(after)[1].audioSegment!.offset).toBeCloseTo(2397.4, 0);
    await expectInStep(after);
  });

  it("a paragraph that is not on the narration's tape is refused by name, and the interview is not searched for it", async () => {
    const ep = paragraphs(withTape, "I have to be clear that Workday is a great company.", END);
    const { asPush } = await planOf(ep);
    // the end is now the first narration line, and the build picks between two takes only on from another line
    expect(asPush.unplaced).toMatchObject([
      { line: ep.draft.split("\n").findIndex((l) => l.startsWith("I have to be clear")) + 1, why: expect.stringContaining("not in the recording") },
      { why: expect.stringContaining("fits more than one place") },
    ]);
    expect(asPush.restores).toEqual([]);
  });

  it("a line said twice, both before the line in front of it on the tape: the build takes neither, so apply refuses with the times", async () => {
    const { asPush } = await planOf(paragraphs(withTape, LATE, END));
    expect(asPush.added).toHaveLength(1);
    expect(asPush.unplaced).toMatchObject([{ words: END.split(" "), why: expect.stringMatching(/fits more than one place \(.*, .*\): pin one with \{@t\}/) }]);
  });

  it("a clip of a recording data.toml does not name stays where it is, whether or not the draft says it", async () => {
    const { stray } = await episode125();
    const doc = structuredClone(withTape.doc);
    tausOf(doc).splice(2, 0, { ...stray, id: "stray-voice" });
    const ep = paragraphs({ ...withTape, doc }, FRONT, END);
    const { after, plan } = await apply(ep);
    expect(plan.pull!.apart.filter((a) => a.tau === "stray-voice")).toMatchObject([{ why: "no source", lines: [] }]);
    expectOthersSame(ep.doc, after.doc);
    expect(tausOf(after.doc).findIndex((t) => t.id === "stray-voice")).toBe(3); // the front paragraph is before it
    expect(tausOf(after.doc)).toHaveLength(tausOf(doc).length + 2);
    expect((await planOf(after)).inStep).toBe(true);
  });

  it("the draft it ends with is a clean cut of both transcripts by the episode-format tool [needs uv]", async () => {
    const ep = paragraphs(withTape, FRONT, END);
    expect(legalCut(ep.draft, ep.sources)).toMatchObject({ ok: true });
  });
});
