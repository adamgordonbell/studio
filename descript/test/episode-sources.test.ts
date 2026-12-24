/** An episode's sources: who says a line, a narration's transcript, takes, and clips of no source. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sequenceTranscriptDrift } from "../lib/episode/sequence-check.js";
import { draftModel } from "../lib/build/draft-model.js";
import { SPEAKER_LINE_RE, speakerLabelFor, UNLABELLED } from "../lib/script.js";
import { draftReader, oneSource, readingOf, type Sources } from "../lib/episode/sources.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { parse, syncText } from "../lib/episode/sync-text.js";
import { inStep, pullComposition, saidApart, type Pull } from "../lib/episode/comp-plays.js";
import { pullNotes } from "../cli/check-rows.js";
import { readTextClip, textClipText } from "../lib/build/line-outcome.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { wordKeys } from "../lib/word-key.js";
import { episode125, headings, labelledSources, retime } from "./episode-walk-harness.js";

describe("who says a line", () => {
  const two: Sources = [...oneSource(""), { unlabelled: true, transcript: "" }];
  const who = (md: string, sources: Sources) => draftModel(md).lines.map(draftReader(sources));
  it("a label is its speaker; a bare paragraph is the unlabelled speaker, once a sequence has one", () => {
    const md = "# Intro\n\n> Sam: Tape.\n\nBare words.\n";
    expect(who(md, two)).toEqual(["sam", UNLABELLED]);
    expect(who(md, oneSource(""))).toEqual(["sam", undefined]);
  });
  it.each([["Adam narration", "Adam Narration"], ["Adam", "Adam"], ["host", "host"], ["Mary Jo", "Mary Jo"], ["the second mic of Sam", "The Second Mic-Of-Sam"], ["???", "Unknown"]])("a voice called %s is written as a label that reads back", (voice, label) => {
    expect(speakerLabelFor(voice)).toBe(label);
    expect(SPEAKER_LINE_RE.exec(`> ${label}: words`)?.[2]).toBe(label);
  });
});

const bareOf = (transcript: string) => readingOf({ transcript, unlabelled: true });

describe("the unlabelled speaker's transcript", () => {
  it("is written bare, reads back as every word of the sequence, and syncs to nothing", async () => {
    const { doc, sources } = await episode125();
    const md = sourceMarkdown(doc, sources[1]);
    expect(md).not.toMatch(/^>/m);
    expect(parse(md, bareOf(md)).toks).toHaveLength(resolveProject(structuredClone(doc)).sequences[1].formattedWords.flatMap((w) => wordKeys(w.bare)).length);
    expect(syncText(md, md, undefined, bareOf(md))).toMatchObject({ differences: 0, breaks: 0 });
  });
  it("a file dumped with labels: one that reads as a label says nothing; one that does not is mended by a sync", async () => {
    const { doc, sources } = await episode125();
    const bare = sourceMarkdown(doc, sources[1]);
    const as = (label: string) => bare.replace(/^(?=\S)/gm, label);
    expect(syncText(as("> Adam Narration: "), bare, undefined, bareOf(bare)).differences).toBe(0);
    expect(syncText(as("> Adam narration: "), bare, undefined, bareOf(bare)).transcript.trim()).toBe(bare.trim());
  });
  it("with a label on some lines and none on others, `check` still takes it as the sequence's text", async () => {
    const { doc, sources } = await episode125();
    const bare = sourceMarkdown(doc, sources[1]);
    let n = 0;
    const mixed = bare.replace(/^(?=\S)/gm, () => (n++ % 3 ? "> Adam Narration: " : ""));
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "narr-mixed-")), "narration.md");
    fs.writeFileSync(file, mixed);
    expect(sequenceTranscriptDrift(structuredClone(doc), sources[1].sequence, file).issues).toEqual([]);
  });
});

describe("what a composition plays", () => {
  it("both sources, in step with the draft it was built from: the pins it has stay, and no other line gets one", async () => {
    const { doc, sources, draft } = await episode125();
    const p = await pullComposition(doc, sources, "draft6", draft);
    expect(p).toMatchObject({ changes: [], asText: [], unpinned: [], pins: [], apart: [] });
    expect(p.draft).toBe(draft);
  });

  it("without the narration named, its clips are listed with their words, not skipped", async () => {
    const { doc, sources, draft } = await episode125();
    const p = await pullComposition(doc, labelledSources(sources), "draft6", draft);
    expect(p.draft).toBe(draft);
    const narr = p.apart.filter((a) => a.why === "no source");
    expect(narr.length).toBeGreaterThan(10);
    expect(narr.every((a) => a.lines.length > 0 && a.text.length > 0)).toBe(true);
  });

  it("a line said by a clip of no source stays and is not asked of the transcript; one the draft lacks is only listed", async () => {
    const { doc, sources, draft, stray } = await episode125();
    const comp = doc.compositions[0].timeline.superTau;
    comp.taus.splice(3, 0, { ...structuredClone(stray), id: "stray" });
    const without = await pullComposition(structuredClone(doc), sources, "draft6", draft);
    expect(without.draft).toBe(draft);
    expect(without.apart).toMatchObject([{ why: "no source", tau: "stray", lines: [] }]);
    const words = without.apart[0].text;
    const withLine = draft.replace("\n\nHello and", `\n\n${words}\n\nHello and`);
    const p = await pullComposition(doc, sources, "draft6", withLine);
    expect(p.draft).toBe(withLine);
    expect(saidApart(p)).toEqual([withLine.split("\n").indexOf(words) + 1]);
  });
});

describe("a pull into a draft with no lines of the tape", () => {
  it.each([["an empty file", ""], ["a file of notes only", "<!-- notes -->\n"]])("%s: the whole composition is written, and then it is in step", async (_, start) => {
    const { doc, sources, draft } = await episode125();
    const p = await pullComposition(structuredClone(doc), sources, "draft6", start);
    expect(inStep(p)).toBe(false);
    expect(p.draft.startsWith(start.trimEnd())).toBe(true);
    // the words the built draft says, in its order, whatever the line breaks
    const said = (d: string) => draftModel(d).lines.flatMap((l) => l.pieces.flatMap((x) => x.words.map((w) => w.norm)));
    expect(said(p.draft)).toEqual(said(draft));
    expect(headings(p.draft)).toEqual(headings(draft));
    const again = await pullComposition(doc, sources, "draft6", p.draft);
    expect([again.draft === p.draft, inStep(again)]).toEqual([true, true]);
  });
});

describe("an interview line the build left as text", () => {
  it.each([["Adam", "some words"], [undefined, "a bare line"], [undefined, "[laughs]no space, so no name"]])("its clip's text reads back: %s / %s", (speaker, text) => {
    expect(readTextClip(textClipText(text, speaker))).toEqual({ ...(speaker ? { speaker } : {}), text });
  });
  const withText = async () => {
    const { doc, sources, draft, stray } = await episode125();
    const text = { id: "left", text: { ...stray.text, string: "[Adam] completely invented words here\n" } } as typeof stray;
    doc.compositions[0].timeline.superTau.taus.splice(3, 0, text);
    const line = "> Adam: completely invented words here";
    const withLine = draft.replace("\n\nHello and", `\n\n${line}\n\nHello and`);
    return { doc, sources, withLine, at: withLine.split("\n").indexOf(line) + 1 };
  };
  it("is named as text, and a pull leaves the line as it is", async () => {
    const { doc, sources, withLine, at } = await withText();
    const p = await pullComposition(doc, sources, "draft6", withLine);
    expect(p.draft).toBe(withLine); // the bracketed name is the clip's label, not words of the line
    expect(p).toMatchObject({ changes: [], asText: [at] });
    expect(inStep(p)).toBe(false);
    expect(pullNotes(p, { episode: "e", projectId: "p", comp: "draft6", draft: "draft6.md" }).join("\n")).toMatch(new RegExp(`line ${at}: text in the composition, so not heard`));
  });
  it("the same with no narration named", async () => {
    const { doc, sources, withLine, at } = await withText();
    const p = await pullComposition(doc, labelledSources(sources), "draft6", withLine);
    expect([p.draft === withLine, p.asText]).toEqual([true, [at]]);
  });
});

describe("takes go out as pins", () => {
  const pull = async (sentence: string, at: number): Promise<{ p: Pull; again: Pull; draft: string }> => {
    const { doc, sources, draft } = await episode125();
    const narr = resolveProject(structuredClone(doc)).sequences[1];
    retime(doc, narr, sentence, at);
    const p = await pullComposition(structuredClone(doc), sources, "draft6", draft);
    return { p, draft, again: await pullComposition(doc, sources, "draft6", p.draft) };
  };
  it("a clip on another take than the draft means: the line gets a pin, and then means it", async () => {
    // said at 1403 and at 1410: the later is the default
    const { p, again } = await pull("Kevin's list runs out, and so she makes up projects of her own. Kevin sees that too", 1403);
    expect(inStep(p)).toBe(false);
    expect(p.pins).toHaveLength(1);
    expect(p.draft).toMatch(/Kevin's list runs out[^\n]* \{@140[34]\.\d\d\}/);
    expect(inStep(again)).toBe(true);
  });
});
