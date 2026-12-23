/** What `descript dump` writes (lib/dump.ts). */
import { describe, expect, it } from "vitest";
import { collectHighlights, dumpComposition, dumpTrack, renderHighlights } from "../lib/dump.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { tierDoc, tierEdit } from "./ui-edit-slice.js";

const bare = (s: string) => s.replace(/^> [^:\n]+: ?/gm, "").replace(/^#+ .*$/gm, "").replace(/\s+/g, " ").trim();

/** To read; `tierDoc()` is a copy to change. */
const DOC = () => tierEdit().doc;

describe("dumpComposition", () => {
  const text = () => DOC().compositions.find((c) => c.name === COMP)!.timeline.superTau.taus.map((t) => t.text.string).join(" ");
  it("holds every word the composition's clips carry, in order, one block a speaker turn", () => {
    const r = dumpComposition(DOC(), COMP);
    expect(bare(r.markdown)).toBe(text().replace(/\s+/g, " ").trim());
    expect(r.stats.tauCount).toBe(DOC().compositions.find((c) => c.name === COMP)!.timeline.superTau.taus.length);
    const speakers = [...r.markdown.matchAll(/^> ([^:\n]+):/gm)].map((m) => m[1]);
    expect(new Set(speakers).size).toBeGreaterThan(1);
  });
  it("uncoalesced is one block a clip: the same words, no fewer blocks", () => {
    const [whole, raw] = [dumpComposition(DOC(), COMP), dumpComposition(DOC(), COMP, { coalesce: false })];
    expect(bare(raw.markdown)).toBe(bare(whole.markdown));
    expect(raw.stats.quoteTaus).toBeGreaterThanOrEqual(whole.stats.quoteTaus);
  });
  it("publish labels a speaker by the name given for it", () => {
    const speaker = /^> ([^:\n]+):/m.exec(dumpComposition(DOC(), COMP).markdown)![1];
    const md = dumpComposition(DOC(), COMP, { publish: true, speakerNames: { [speaker.toLowerCase()]: "The Host" } }).markdown;
    expect(md).toContain("**The Host:**");
    expect(md).not.toMatch(/^> /m);
  });
  it("a heading marker is a heading", () => {
    const doc = tierDoc();
    const { timeline } = doc.compositions.find((c) => c.name === COMP)!;
    timeline.noAudioTrack = { components: [{ type: "markerComponent", id: "m1", text: "The start", tauAnchor: { tauId: timeline.superTau.taus[0].id, location: 0 } }] } as never;
    const r = dumpComposition(doc, COMP);
    expect(r.markdown).toMatch(/^#+ The start$/m);
    expect(r.stats.markerCount).toBe(1);
  });
});

describe("dumpTrack", () => {
  it("one speaker's words, by the track's name or its id", () => {
    const { name, id } = DOC().sequenceScenes![0];
    const md = dumpTrack(DOC(), name!, {});
    expect(id).toBeTruthy();
    expect(new Set([...md.matchAll(/^> ([^:\n]+):/gm)].map((m) => m[1])).size).toBe(1);
    expect(bare(md).length).toBeGreaterThan(100);
  });
  it("lists the tracks when there is none of that name", () => {
    expect(() => dumpTrack(DOC(), "nobody", {})).toThrow(new RegExp(`no track "nobody" \\(have: .*${DOC().sequenceScenes![0].name}`));
  });
});

describe("highlights", () => {
  const marked = () => {
    const doc = tierDoc();
    doc.highlighters = [{ id: "h1", name: "Rose" }] as never;
    const { taus } = doc.compositions.find((c) => c.name === COMP)!.timeline.superTau;
    taus[1].text = { string: "one two\nthree four", attributes: [{ attribute: { name: "highlight", value: "h1" }, range: { location: 4, length: 9 } }, { attribute: { name: "bold", value: "1" }, range: { location: 0, length: 3 } }] } as never;
    taus[2].text = { ...taus[2].text, attributes: [{ attribute: { name: "highlight", value: "gone" }, range: { location: 0, length: 3 } }] } as never;
    return { doc, taus };
  };
  it("the marked words, their colour and clip start; a colour the palette lost shows its id", () => {
    const { doc, taus } = marked();
    const seg = taus[0].audioSegment!;
    const hits = collectHighlights(doc, COMP);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ comp: COMP, colour: "Rose", tauId: taus[1].id, text: "two\nthree", context: "one two three four" });
    expect(hits[0].time).toBeCloseTo(seg.duration / (seg.speed ?? 1), 6);
    expect(hits[1].colour).toBe("gone");
    expect(collectHighlights(doc, "another")).toEqual([]);
  });
  it("reports them by composition; nothing for none", () => {
    const hit = { comp: "A", time: 61.2, colour: "Rose", tauId: "01234567-89ab-4cde-8f01-23456789abcd", text: "two\nthree", context: "ctx" };
    expect(renderHighlights([hit, { ...hit, comp: "B" }])).toBe(
      ["## A\n", "- **1:01.2** · Rose · `01234567`", "  > two three", "  <sub>ctx</sub>", "\n## B\n", "- **1:01.2** · Rose · `01234567`", "  > two three", "  <sub>ctx</sub>"].join("\n") + "\n",
    );
    expect(renderHighlights([])).toBe("");
  });
});
