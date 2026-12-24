/**
 * An episode is sequences and speakers: the same tape in three shapes. Each is built, and then a build
 * places every line, `check` holds, a pull is in step, and an apply of a small edit touches the clips of
 * that edit only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { pullNotes } from "../cli/check-rows.js";
import { draftModel } from "../lib/build/draft-model.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { pickSequence, sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { draftReader, readingOf } from "../lib/episode/sources.js";
import { apply, build, clipSaying, cutClip, episode125, expectInStep, expectOthersSame, pull, pushTranscript, sync, tausOf, type Episode } from "./episode-walk-harness.js";
import { applyHeld, buildPlaysTheSame, pullHeld } from "./episode-walk-laws.js";
import { oneInTwo, twoConversations } from "./episode-shapes.js";

const refOf = (ep: Episode, name: string) => pickSequence(resolveProject(structuredClone(ep.doc)), name).mediaRef.id;
const refSaying = (ep: Episode, words: string) => clipSaying(ep.doc, words).audioSegment?.mediaRefId;
/** The first and the last pages of the draft: every sequence and every speaker, in a quarter of the lines. */
const short = (ep: Episode): Episode => {
  const bs = ep.draft.split("\n\n");
  return { ...ep, draft: [...bs.slice(0, 13), ...bs.slice(-9)].join("\n\n") };
};
const LUNCH = "When lunchtime came, I would look around"; // Gwyn's
const ALOUD = "I still think computers are easier to talk to"; // read

describe.each([
  { shape: "one unlabelled, one of two people", start: async (): Promise<Episode> => episode125(), second: "Narration", text: false },
  { shape: "two people in each of two, no bare line", start: twoConversations, second: "Narration", text: false },
  { shape: "one person in both, two bare lines of nobody", start: () => oneInTwo(false), second: "Read", text: true },
  { shape: "one person in two, bare lines of a third", start: () => oneInTwo(true), second: "Read", text: false },
])("$shape", ({ start, second, text }) => {
  let ep: Episode;
  beforeAll(async () => {
    ep = await build(short(await start()));
  });

  it("the build places every line that has a sequence, each in its own", async () => {
    const read = draftReader(ep.sources), lines = draftModel(ep.draft).lines.filter((l) => l.pieces.length);
    const silent = tausOf(ep.doc).filter((t) => !t.audioSegment);
    expect(silent).toHaveLength(lines.filter((l) => read(l) === undefined).flatMap((l) => l.pieces).length);
    expect(silent.length > 0).toBe(text);
    expect([refSaying(ep, LUNCH), refSaying(ep, ALOUD)]).toEqual([refOf(ep, "Adam and Gwyn"), refOf(ep, second)]);
  });

  it("check holds, a pull is in step, and so is every other reader", async () => {
    await expectInStep(ep);
    await buildPlaysTheSame(ep);
  });

  it("a line trimmed in the draft, of either sequence: its clip alone is cut", async () => {
    for (const [from, to] of [[LUNCH, "I would look around"], [ALOUD, "computers are easier to talk to"]]) {
      expect(ep.draft.split(from)).toHaveLength(2);
      const edited = { ...ep, draft: ep.draft.replace(from, to) };
      const { after, refused } = await applyHeld(edited);
      expect(refused).toBeUndefined();
      expectOthersSame(ep.doc, after.doc, new Set([clipSaying(ep.doc, from).id]));
      expect(refSaying(after, to)).toBe(refSaying(ep, from));
    }
  });

  it("a line cut from the composition leaves the draft, and is put back from its own sequence", async () => {
    for (const words of [LUNCH, ALOUD]) {
      const cut = await pullHeld(cutClip(ep, words));
      expect(cut.draft).not.toContain(words);
      const { after } = await apply({ ...cut, draft: ep.draft });
      expect(refSaying(after, words)).toBe(refSaying(ep, words));
      await expectInStep(after);
    }
  });

  it("a word corrected in the second sequence: sync carries it into its transcript and the draft, and no other", () => {
    const [first, source] = ep.sources;
    const pushed = pushTranscript(ep, source, source.transcript.replaceAll("easier to talk to", "simpler to talk to"));
    const after = sync(pushed);
    expect(after.draft).toBe(ep.draft.replace("easier to talk to", "simpler to talk to"));
    expect(after.sources[0].transcript).toBe(first.transcript);
    expect(after.sources[1].transcript).toBe(sourceMarkdown(structuredClone(pushed.doc), source));
  });

  it("bare paragraphs that are nobody's: said once, by every command that would not notice a change to one", async () => {
    const p = await pull(ep), said = pullNotes(p, { episode: "e", projectId: "p", comp: "draft6", draft: "draft6.md" }).filter((n) => /bare paragraphs of the draft are text only/.test(n));
    expect([p.bareIsText, said.length]).toEqual([text, text ? 1 : 0]);
  });
});

describe("a person in two sequences", () => {
  let ep: Episode;
  beforeAll(async () => { ep = await build(short(await oneInTwo(false))); });

  it("a transcript of one voice is written bare, and read as the person data.toml names", () => {
    expect(ep.sources[1].transcript).not.toMatch(/^>/m);
    expect(sourceMarkdown(structuredClone(ep.doc), ep.sources[1])).toBe(ep.sources[1].transcript);
    expect(readingOf(ep.sources[1]).voice).toEqual({ key: "adam", label: "> Adam: " });
  });

  it("a clip of one dragged into the words of the other: two lines, for a line is of one recording", async () => {
    const clip = clipSaying(ep.doc, ALOUD), other = clipSaying(ep.doc, "Hello and welcome");
    const doc = structuredClone(ep.doc), taus = tausOf(doc);
    taus.splice(taus.findIndex((t) => t.id === clip.id), 1);
    taus.splice(1, 0, structuredClone(clip)); // straight after his first line of the interview
    expect(other.id).not.toBe(clip.id);
    const after = await pullHeld({ ...ep, doc });
    expect(after.draft).toMatch(/\n\n> Adam: [^\n]* That\n\n> Adam: I still think computers/);
    await buildPlaysTheSame(after);
  });
});
