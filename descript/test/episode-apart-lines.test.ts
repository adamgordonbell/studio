/** Which line a clip of no sequence says, and what `apply` does when none does. */
import { describe, expect, it } from "vitest";
import { pushVerdict, unsaidLines } from "../cli/comp-roundtrip.js";
import { planDraft } from "../lib/comp-roundtrip/apply-draft.js";
import { applyPush } from "../lib/comp-roundtrip/push.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { partsSaid, type LineWords } from "../lib/episode/apart-lines.js";
import { notPlayed, pullComposition, unsaidClips } from "../lib/episode/comp-plays.js";
import type { Played } from "../lib/episode/plays.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import type { DescriptDocument } from "../lib/types.js";
import { clipsOf, CUT, FIXTURES, HOST, recite, SEQ } from "./edit-table-fixtures.js";

/** Lines of `who: words`, and clips the same: `*` in front of one that plays its recording directly. */
function parts(draft: string[], comp: string[]) {
  const toks: { spk: string; norm: string }[] = [];
  const plays = comp.map((c, i): Played => {
    const [, direct, spk, text] = /^(\*?)(\w+): (.*)$/.exec(c)!;
    if (direct) return { why: "recording", tau: `t${i}`, text, says: spk };
    const from = toks.length;
    toks.push(...text.split(" ").map((norm) => ({ spk, norm })));
    return { tau: `t${i}`, toks: toks.slice(from).map((_, k) => from + k) };
  });
  const rows = draft.map((d, i): LineWords => { const [who, text] = d.split(": "); return { line: i + 1, who, norms: text.split(" ") }; });
  return [...partsSaid(plays, (t) => toks[t], rows).values()].map((ps) => ps.map((p) => [p.line, p.from, p.to]));
}

describe("the line a clip of no sequence says", () => {
  const comp = ["ann: one two", "*sam: okay here is more", "ann: three four", "bo: okay", "sam: okay"];
  it.each<[string, string[], string[], number[][][]]>([
    ["its own, among others that say one of its words", ["ann: one two", "sam: okay here is more", "ann: three four", "bo: okay", "sam: okay"], comp, [[[2, 0, 4]]]],
    ["none, when its own is cut", ["ann: one two", "ann: three four", "bo: okay", "sam: okay"], comp, []],
    ["none, when the words are another speaker's", ["ann: one two", "bo: okay here is more", "ann: three four", "bo: okay", "sam: okay"], comp, []],
    ["none, when some of its words are cut", ["ann: one two", "sam: here is more", "ann: three four", "bo: okay", "sam: okay"], comp, []],
    ["none, when the only line that says it is somewhere else", ["ann: one two", "ann: three four", "bo: okay", "sam: okay", "sam: okay here is more"], comp, []],
    ["its own beside an edit of a line next to it", ["ann: one", "sam: okay here is more", "ann: three four", "bo: okay", "sam: okay"], comp, [[[2, 0, 4]]]],
    ["the line at the end of the passage it moved with", ["bo: okay", "sam: okay", "ann: one two", "sam: okay here is more", "ann: three four"], comp, [[[4, 0, 4]]]],
    ["the words of a line it says a part of", ["ann: one two well said three"], ["ann: one two", "*ann: well said", "ann: three"], [[[1, 2, 4]]]],
    ["two lines, a hesitation between them", ["bo: one", "ann: um well", "ann: said", "bo: two"], ["bo: one", "*ann: well said", "bo: two"], [[[2, 0, 2], [3, 0, 1]]]],
    ["not the line of a clip of the sequence that says the same beside it", ["bo: one", "ann: okay", "bo: two"], ["bo: one", "ann: okay", "*ann: okay", "bo: two"], []],
    ["neither of two that nothing tells apart", ["ann: hi", "bo: x", "ann: hi", "bo: x", "ann: hi", "ann: end"], ["bo: x", "*ann: hi"], []],
  ])("%s", (_name, draft, clips, want) => expect(parts(draft, clips)).toEqual(want));
});

const SOURCE = { sequence: SEQ };

/** The guest's turn, the host's first turn played from his recording, his third, and one word of his first again. */
function direct(): { doc: DescriptDocument; draft: string } {
  const doc = FIXTURES.plain();
  const [host, guest, third, word] = clipsOf(doc);
  recite(host, HOST, 0, 5);
  recite(guest, SEQ, 5, 5);
  recite(third, SEQ, 10, 3);
  recite(word, SEQ, 2, 1);
  clipsOf(doc).splice(0, 4, guest, host, third, word);
  return { doc, draft: "> Guest: Foxtrot golf hotel, india juliet.\n\n> Host: Alpha bravo, charlie delta echo.\n\n> Host: Kilo lima mike,\n\n> Host: charlie\n" };
}
const planOf = (doc: DescriptDocument, draft: string, recorded?: string) => {
  const project = resolveProject(structuredClone(doc));
  return planDraft(project, [{ ...SOURCE, transcript: sourceMarkdown(structuredClone(doc), SOURCE) }], CUT, draft, recorded).then((plan) => ({ plan, res: applyPush(project, plan.map, plan.plan) }));
};
const words = (doc: DescriptDocument, draft: string) => pullComposition(structuredClone(doc), [{ ...SOURCE, transcript: sourceMarkdown(structuredClone(doc), SOURCE) }], CUT, draft);

describe("apply, with a clip that plays a recording directly", () => {
  it("its line cut: no other line is taken for it, no clip is touched, and the clip is named as what stops the apply", async () => {
    const { doc, draft } = direct();
    const cut = draft.replace(/> Host: Alpha.*\n\n/, "");
    const { plan, res } = await planOf(doc, cut);
    expect([...res.touched]).toEqual([]);
    expect(plan.unsaid).toMatchObject([{ why: "recording", text: "Alpha bravo, charlie delta echo.", says: "host" }]);
    expect(unsaidLines(plan.unsaid, { draft: "d.md", comp: CUT, projectId: "x" }).join("\n")).toMatch(/cut-1: "Alpha bravo.*[^]*edit-comp/);
  });

  it("its line there: a cut beside it goes through, and the result plays the draft", async () => {
    const { doc, draft } = direct();
    const cut = draft.replace("Foxtrot golf hotel, ", "");
    const { plan, res } = await planOf(doc, cut);
    expect(plan.unsaid).toEqual([]);
    expect(pushVerdict(plan.plan, res, [], false).refusals).toEqual([]);
    expect(clipsOf(res.project.doc).map((t) => t.text.string.trim())).toEqual(["india juliet.", "Alpha bravo, charlie delta echo.", "Kilo lima mike,", "charlie"]);
    expect(notPlayed(await words(res.project.doc, cut))).toEqual([]);
  });

  it("a result that lacks words of the draft is seen by asking the draft, whatever the plan expected", async () => {
    const { doc, draft } = direct();
    clipsOf(doc).pop();
    const said = await words(doc, draft);
    expect(notPlayed(said).map((c) => c.before)).toEqual(["> Host: charlie"]);
    expect(notPlayed({ changes: [{ line: 1, before: "> Host: um, charlie", after: ["> Host: charlie {@0:02}"] }] })).toEqual([]);
  });

  it("a clip of a recording that is no source's: named only when the draft it was last in step with said it", async () => {
    const { doc, draft } = direct();
    const stray = clipsOf(doc)[1];
    stray.audioSegment!.mediaRefId = "music" as never;
    const cut = draft.replace(/> Host: Alpha.*\n\n/, "");
    expect((await planOf(doc, cut)).plan.unsaid).toEqual([]);
    expect((await planOf(doc, cut, cut)).plan.unsaid).toEqual([]);
    expect((await planOf(doc, cut, draft)).plan.unsaid).toMatchObject([{ why: "no source", tau: stray.id }]);
    expect(unsaidClips(await words(doc, draft))).toEqual([]);
  });
});
