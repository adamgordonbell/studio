/** The smallest case of each odd edit the random walk (episode-walk-random.test.ts) has broken a law with. */
import { beforeAll, describe, expect, it } from "vitest";
import { pullNotes } from "../cli/check-rows.js";
import { pieceOf } from "../lib/clip-piece.js";
import { asRef } from "../lib/clock-types.js";
import { pullBare } from "../lib/comp-roundtrip/pull-bare.js";
import { pullComp } from "../lib/comp-roundtrip/pull.js";
import { applyPush, planPush } from "../lib/comp-roundtrip/push.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyHeld, buildPlaysTheSame, pullHeld } from "./episode-walk-laws.js";
import { apply, build, clipSaying, COMP, cutClip, editClips, episode125, labelledSources, expectOthersSame, pull, takeNarrationOut, tausOf, tryApply, type Episode } from "./episode-walk-harness.js";

let start: Episode;
beforeAll(async () => { start = await build(await episode125()); });

const FIRST = "> Adam: I, I'm here", LAST = "So until next time";
/** The draft with its paragraphs changed; `at` finds the one that starts with some text. */
const edited = (change: (blocks: string[], at: (start: string) => number) => void, ep = start): Episode => {
  const blocks = ep.draft.trimEnd().split("\n\n");
  change(blocks, (text) => { const i = blocks.findIndex((b) => b.startsWith(text)); if (i < 0) throw new Error(`no line: ${text}`); return i; });
  return { ...ep, draft: `${blocks.join("\n\n")}\n` };
};
const withLine = (after: string, line: string) => edited((bs, at) => void bs.splice(at(after) + 1, 0, line));
/** The clip that says `words`, from and to other times. */
const dragged = (words: string, from: number, to: number, ep = start): Episode => editClips(ep, () => {
  const { id, audioSegment: a } = clipSaying(ep.doc, words);
  if (!a) throw new Error("no audio");
  return [{ type: "replaceTau", tauId: id, newTaus: [pieceOf(a, asRef(a.offset + from), a.duration - from + to)] }];
});
const saysWhy = async (ep: Episode): Promise<string> => { const r = await tryApply(ep); return "refused" in r ? r.refused.join("\n") : "not refused"; };

describe("apply", () => {
  it.each([
    ["the first line to the very end", (bs: string[], at: (s: string) => number) => void bs.push(...bs.splice(at(FIRST), 1)), FIRST.slice(8)],
    ["the last line to the front", (bs: string[], at: (s: string) => number) => void bs.splice(at(FIRST), 0, ...bs.splice(at(LAST), 1)), LAST],
  ])("%s: one clip is moved", async (_, change, words) => {
    const { result } = await apply(edited(change));
    expect(result.steps.flatMap((s) => s.edits.flatMap((e) => (e.type === "moveTaus" ? e.tauIds : [])))).toEqual([clipSaying(start.doc, words).id]);
  });

  it.each([["an empty draft", ""], ["a draft of headings only", "# Intro\n\n# Outro\n"]])("%s is refused: a composition cannot be empty", async (_, draft) => {
    expect(await saysWhy({ ...start, draft })).toMatch(/no line to play, and a composition cannot be empty/);
  });

  it("a line whose words another line far from it says too goes in", async () => {
    await applyHeld(withLine("> Gwyn: he said to me", "> Adam: I, I'm here and I do what I do"));
  });

  it.each(["> Adam: I found working with computers easier than", "> Gwyn: And the"])("a new line plays its words where they are said in a row, not where they can be picked out: %s", async (line) => {
    const { refused } = await applyHeld(withLine("the team itself has to change", line));
    expect(refused).toBeUndefined();
  });

  it("a clip dragged out into the next line's words, against the old draft: the next line's clip is as it was", async () => {
    const ep = dragged("I didn't show up to standup", 0, 1);
    const { after } = await applyHeld(ep);
    expectOthersSame(ep.doc, after.doc, new Set([clipSaying(ep.doc, "I didn't show up to standup").id]));
  });

  it("a clip dragged back onto a word the line before it ends in: that line's clip is as it was", async () => {
    const ep = dragged("I simply had had enough", -0.65, 0);
    expect(clipSaying(ep.doc, "right? I simply had had enough").id).toBe(clipSaying(start.doc, "I simply had had enough").id);
    const { after } = await applyHeld(ep);
    expectOthersSame(ep.doc, after.doc, new Set([clipSaying(ep.doc, "right? I simply had had enough").id]));
  });

  it("with no narration recorded, a line moved away leaves the text clip after it where it is", async () => {
    const { doc, draft, sources } = await episode125();
    takeNarrationOut(doc);
    const text = await build({ doc, draft, sources: labelledSources(sources) });
    const next = "The problem is she's coasting", at = (e: Episode) => tausOf(e.doc).findIndex((t) => t.text.string.startsWith(next));
    const { after } = await apply(edited((bs, find) => void bs.push(...bs.splice(find("> Gwyn: I have to be clear"), 1)), text));
    expect(tausOf(after.doc)[at(after) + 1].id).toBe(tausOf(text.doc)[at(text) + 1].id);
  });

  it("a line brought back between two others it runs on from and into: their clips are as they were", async () => {
    const cut = cutClip(start, "It turns out that, yeah");
    const { after } = await apply(cut);
    expectOthersSame(cut.doc, after.doc);
    expect(tausOf(after.doc)).toHaveLength(tausOf(start.doc).length);
  });
});

describe("comp-push", () => {
  it("of a bare pull nobody edited: no edit, though a line cut in two there reads like another line", async () => {
    const longer = dragged("he said to me", 0, 0.27), a = clipSaying(longer.doc, "he said to me").audioSegment;
    if (!a) throw new Error("no audio");
    const after = clipSaying(longer.doc, 'He said, "Because').id;
    const ep = editClips(longer, () => [{ type: "insertTaus", afterTauId: after, newTaus: [{ ...pieceOf(a, a.offset, a.duration), mediaRefId: a.mediaRefId }] }]);
    const project = resolveProject(structuredClone(ep.doc)), { map, markdown } = await pullBare(project, pullComp(project, COMP), ep.sources);
    expect(applyPush(project, map, planPush(project, map, markdown)).steps).toEqual([]);
  });
});

describe("pull", () => {
  it("a line cut in front of one that starts with a word of it: the next line keeps that word", async () => {
    const gone = start.draft.split("\n\n").find((b) => b.startsWith("> Gwyn: I didn't show up to standup"));
    const after = await pullHeld(cutClip(start, "I didn't show up to standup"));
    expect(after.draft).toBe(start.draft.replace(`${gone}\n\n`, ""));
  });

  it("a clip dragged out over a long silence: the words join the line, and a build finds both sides", async () => {
    const after = await pullHeld(dragged("Then Kevin's list runs out", 0, 0.8));
    expect(after.draft.split("\n\n").find((b) => b.startsWith("Then Kevin's list"))).toMatch(/that too So Gwendolyn takes the \{@1410\.21\}$/);
    await buildPlaysTheSame(after);
  });

  it("a clip dragged back over the end of the line before: in step, and the pull says a build would play it once", async () => {
    const p = await pull(dragged("And I would say, \"Let's go have team lunch", -2.28, 0));
    expect(p.draft).toContain("\n\n> Gwyn: table with me. And I would say,");
    expect(pullNotes(p, { episode: "e", projectId: "p", comp: "draft6", draft: "draft6.md" }).join("\n")).toMatch(/a line near it plays some of the audio of "table with me\. And I would say.*a build would play it once/);
  });
});
