/** Headings go both ways between a draft and its composition: `pull` writes the composition's, `apply`
 *  the draft's, and after either the two are in step (lib/episode/headings.ts). */
import { beforeAll, describe, expect, it } from "vitest";
import { pieceOf } from "../lib/clip-piece.js";
import { matchHeadings, type Mark, type Written } from "../lib/comp-roundtrip/headings.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { inStep } from "../lib/episode/comp-plays.js";
import type { Tau } from "../lib/types.js";
import {
  apply, build, clipSaying, editClips, editMarkers, episode125, expectCleanCut, expectOthersSame, labelledSources, planOf, pull, saidAt, takeNarrationOut, tausOf,
  type Episode, type MarkerAt,
} from "./episode-walk-harness.js";

let ep: Episode, stray: Tau, textOnly: Episode;
beforeAll(async () => {
  const e = await episode125();
  ({ stray } = e);
  ep = await build(e);
  const doc = structuredClone(e.doc);
  takeNarrationOut(doc);
  textOnly = await build({ doc, sources: labelledSources(e.sources), draft: e.draft });
});

const swap = (e: Episode, from: string, to: string): Episode => {
  if (e.draft.split(from).length !== 2) throw new Error(`not once in the draft: ${from}`);
  return { ...e, draft: e.draft.replace(from, () => to) };
};
const kinds = async (e: Episode) => (await pull(e)).headings.map((h) => `${h.kind}: ${h.text}`);
/** In step, for a pull and for an apply. (Every other reader is asked in the walks, whose steps have headings too.) */
async function expectAgreed(e: Episode): Promise<void> {
  const { pull: p, inStep: done } = await planOf(e);
  expect([p?.draft === e.draft, p?.headings, done]).toEqual([true, [], true]);
}
/** Pulled, and then held to: in step, and a second pull changes nothing. */
async function pulled(e: Episode): Promise<Episode> {
  const after = { ...e, draft: (await pull(e)).draft };
  await expectAgreed(after);
  return after;
}
async function applied(e: Episode): Promise<Episode> {
  const { after } = await apply(e);
  await expectAgreed(after);
  return after;
}
const at = (e: Episode, words: string, inside?: string): Pick<MarkerAt, "tauId" | "location"> => {
  const t = clipSaying(e.doc, words);
  return { tauId: t.id, location: inside === undefined ? 0 : t.text.string.indexOf(inside) };
};
const mark = (e: Episode, m: MarkerAt) => editMarkers(e, (ms) => [...ms, m]);

describe("what moves no heading", () => {
  const FRONT = "But yeah, I'm starting this new job at Temporal and I'm excited";
  /** A clip of narration put in front of the first clip, as a hand would. */
  const inFront = (e: Episode): Episode => {
    const seq = resolveProject(structuredClone(e.doc)).sequences.find((s) => s.transcript.name === "Narration")!;
    const [s, z] = saidAt(seq, FRONT, 3081), like = tausOf(e.doc)[0].audioSegment!;
    const put = editClips(e, () => [{ type: "insertTaus", afterTauId: tausOf(e.doc)[0].id, newTaus: [{ ...pieceOf(like, (s - 0.02) as typeof like.offset, z - s + 0.04), mediaRefId: seq.mediaRef.id }] }]);
    return editClips(put, () => [{ type: "moveTaus", tauIds: [tausOf(put.doc)[1].id], beforeTauId: tausOf(put.doc)[0].id }]);
  };
  const patched = (e: Episode, before: string): Episode => {
    const doc = structuredClone(e.doc), taus = tausOf(doc);
    taus.splice(taus.findIndex((t) => t.text.string.startsWith(before)), 0, { ...structuredClone(stray), id: "stray" });
    return { ...e, doc };
  };

  it("a paragraph a pull puts in front, with a line further down that a clip of no source says", async () => {
    const e = inFront(swap(patched(ep, "Right."), "> Gwyn: Right.", `${stray.text.string.trim()}\n\n> Gwyn: Right.`));
    const p = await pull(e);
    expect(p.headings.map((h) => h.text)).toEqual(["Intro"]); // on the clip that was first, and is not now
    expect(p.draft).toContain(`<!-- vale off -->\n\n${FRONT}\n\n# Intro\n\n> Adam: I, I'm here`);
    expect(p.saidInDraft).toEqual([p.draft.split("\n").indexOf(stray.text.string.trim()) + 1]);
    const again = await pull({ ...e, draft: p.draft });
    expect([again.draft === p.draft, inStep(again)]).toEqual([true, true]);
  });
  it("a line of which a clip of no source says a part", async () => {
    const e = swap(patched(ep, "Hello and welcome"), "Hello and welcome", `${stray.text.string.trim()} Hello and welcome`);
    expect((await pull(e)).headings).toEqual([]);
  });
  it("a clip's text that spells a word as two", async () => {
    const doc = structuredClone(ep.doc), [t] = tausOf(doc);
    t.text.string = t.text.string.replace("computers", "com-puters");
    expect(await kinds({ ...ep, doc })).toEqual([]);
  });
});

describe("pull: the composition's headings are written into the draft", () => {
  it("one added, one taken out, one reworded, one moved: only those lines change", async () => {
    const e = editMarkers(ep, (ms) => ms.flatMap((m) =>
      m.text === "Kevin (D)" ? [] : m.text === "Intro" ? [{ ...m, text: "Cold open" }] : m.text === "Outro" ? [{ ...m, ...at(ep, "So until next time") }] : [m]).concat({ text: "Lunch", ...at(ep, "When lunchtime came") }));
    expect(inStep(await pull(e))).toBe(false); // the one relation check, pull and apply ask
    expect(await kinds(e)).toEqual(["reworded: Intro", "not in composition: Kevin (D)", "moved: Outro", "not in draft: Lunch"]);
    const want = [
      ["# Intro\n", "# Cold open\n"], ["## Kevin (D)\n\n", ""], ["# Outro\n\n", ""], ["So until next time", "# Outro\n\nSo until next time"], ["> Gwyn: When lunchtime", "## Lunch\n\n> Gwyn: When lunchtime"],
    ].reduce((x, [a, b]) => swap(x, a, b), ep).draft;
    expect((await pulled(e)).draft).toBe(want);
  });
  it("a marker inside a line splits it at that word, for a label, a pin and a join alike: a clean cut", async () => {
    const marked = [
      { text: "Now", ...at(ep, "there were two ways out", "And the only way out") },
      { text: "Pinned", ...at(ep, "So Gwendolyn takes the weekend", "You know") },
      { text: "Joined", ...at(ep, "and the team kind of has that") },
    ].reduce(mark, ep);
    const e = await pulled(marked);
    expect(e.draft).toBe([
      ["enough of him. And the only", "enough of him.\n\n## Now\n\n> Gwyn: And the only"],
      ["this problem. You know, Jeff", "this problem. {@2243.39}\n\n## Pinned\n\nYou know, Jeff"],
      ["would miss. {@2243.39}", "would miss."],
      ["what they were doing ... and the team", "what they were doing\n\n## Joined\n\n> Gwyn: and the team"],
    ].reduce((x, [a, b]) => swap(x, a, b), ep).draft);
    expectCleanCut(e);
  });
  it("two at one place come in the markers' order", async () => {
    const e = editMarkers(ep, (ms) => ms.flatMap((m) => (m.text === "The Job She Didn't Believe In" ? [] : m.text === "Kevin (D)" ? [m, { ...m, id: undefined, text: "Second" }] : [m])));
    expect((await pulled(e)).draft).toContain("noticed\n\n## Kevin (D)\n\n## Second\n\n> Gwyn: Uh, his name");
  });
});

describe("apply: the draft's headings are the composition's", () => {
  it("one added, one taken out: the markers a build of that draft makes, and no clip touched", async () => {
    const e = swap(swap(ep, "## Kevin (D)\n\n", ""), "> Gwyn: When lunchtime", "## Lunch\n\n> Gwyn: When lunchtime");
    const { after, result } = await apply(e);
    expect(result.headings.map((h) => h.kind)).toEqual(["not in composition", "not in draft"]);
    expectOthersSame(ep.doc, after.doc);
    await expectAgreed(after);
    const markers = (x: Episode) => x.doc.compositions.find((c) => c.name === "draft6")!.timeline.noAudioTrack!.components.map((c) => {
      const { tauAnchor } = c as { tauAnchor: { tauId: string; location: number } };
      return { ...c, id: "", tauAnchor: undefined, on: tausOf(x.doc).findIndex((t) => t.id === tauAnchor.tauId), at: tauAnchor.location };
    });
    expect(markers(after)).toEqual(markers(await build(e)));
  });
  it("before a paragraph that is still text, and out again", async () => {
    const line = "The problem is she's coasting and somebody has noticed";
    const e = await applied(swap(textOnly, line, `## Noticed\n\n${line}`));
    expectOthersSame(textOnly.doc, e.doc);
    expect((await applied(swap(e, "## Noticed\n\n", ""))).draft).toBe(textOnly.draft);
  });
  it("with nothing after it: on the last clip, as a build has it", async () => {
    const e = { ...ep, draft: `${ep.draft.trimEnd()}\n\n# The end\n` };
    await expectAgreed(await build(e));
    await applied(e);
  });
  it("around one that stays, one reworded, one taken out, and one with an edit of the words beside it", async () => {
    const e = swap(swap(ep, "## Kevin (D)", "## Before\n\n## Kevin (D)\n\n## After"), "# Intro", "# Cold open");
    await applied(swap(swap(e, "# Outro\n\n", ""), "> Gwyn: Right. Yeah. Well, it turns", "## Tools\n\n> Gwyn: Well, it turns"));
  });
});

describe("which marker a heading is", () => {
  const h = (s: string): { text: string; n: number; before: string } => ({ text: s[0], n: Number(s.slice(1)), before: "" });
  const of = (written: string[], marks: string[]) =>
    matchHeadings(written.map((s): Written => ({ ...h(s), line: 1 })), marks.map((s): Mark => ({ ...h(s), id: s }))).pairs.map((p) => `${written[p.written]} ${p.kind} ${marks[p.mark]}`);
  it.each([
    ["the same", ["A0", "B0", "C4"], ["A0", "B0", "C4"], ["A0 same A0", "B0 same B0", "C4 same C4"]],
    ["one worded anew", ["A0", "B4"], ["A0", "X4"], ["A0 same A0", "B4 reworded X4"]],
    ["one that moved to where another was is that one, moved", ["A4"], ["A0", "B4"], ["A4 moved A0"]],
    ["two that changed places", ["A0", "B0"], ["B0", "A0"], ["A0 moved A0", "B0 same B0"]],
    ["one worded anew that would have to pass another is another", ["A0", "B0"], ["B0", "X0"], ["B0 same B0"]],
    ["the same words twice: each its own", ["A0", "A4"], ["A4"], ["A4 same A4"]],
    ["other words elsewhere are another", ["A0"], ["B4"], []],
  ])("%s", (_, written, marks, pairs) => expect(of(written, marks)).toEqual(pairs));
});
