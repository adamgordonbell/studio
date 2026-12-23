/**
 * The laws of a clip's text (docs/text-and-rollup-laws.md), over every clip of every backup in
 * test/fixtures, which the app wrote, and over small made-up texts: cutting a clip and joining the
 * pieces gives its text back, whatever stands at its ends.
 */
import { describe, expect, it } from "vitest";
import { asRef, asSeq } from "../lib/clock-types.js";
import { ALL_SCENES, documentScenes } from "../lib/doc-scenes.js";
import { holdsRecordedText } from "../lib/coordinate-clock.js";
import { attributesOfPiece } from "../lib/text-attributes.js";
import { carveText, type CarveSource } from "../lib/store/carve.js";
import type { RecordingSpec } from "../lib/store/types.js";
import { BLANK, clipTextOf, endingOf, fillIn, isBlank, joinTexts, printClipText, reword } from "../lib/text-of-clip.js";
import { asSeqWords } from "../lib/text-layer.js";
import { pairTextWithAlignment } from "../lib/text/formatted-word.js";
import type { AlignmentWord, AudioTau, DescriptDocument, FormattedWord } from "../lib/types.js";
import { wordSliceIndex } from "../lib/word-slice.js";
import { numbers, oneOf, type Next } from "./conversation.js";
import { backupDoc } from "./fixture-docs.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { WHOLE } from "./ui-edit-slice.js";

type Recorded = AudioTau;
interface Clip { where: string; clip: Recorded; words: AlignmentWord[]; paired: FormattedWord[] | undefined }

/** Every clip that plays a recording or a sequence, on any timeline, with the words in its span. */
function clipsOf(doc: DescriptDocument): Clip[] {
  const alignment = new Map(doc.mediaLibrary.mediaRefs.map((r) => [r.id, r.voiceover?.metadata?.alignment ?? []]));
  const slicers = new Map([...alignment].map(([id, raw]) => [id, wordSliceIndex(raw)]));
  return (ALL_SCENES).flatMap((kind) =>
    [...documentScenes(doc, [kind])].flatMap(({ scene, taus }) =>
      taus.flatMap((tau) => {
        if (!holdsRecordedText(tau) || tau.audioSegment.channels === "video") return [];
        const { mediaRefId, offset, duration } = tau.audioSegment;
        const words = slicers.get(mediaRefId)?.(offset, asRef(offset + duration)) ?? [];
        let paired: FormattedWord[] | undefined;
        try { paired = pairTextWithAlignment(tau.text.string, words); } catch { paired = undefined; }
        return [{ where: `${kind} ${scene.name ?? scene.id} ${tau.id}`, clip: tau as Recorded, words, paired }];
      }),
    ),
  );
}

/** Cut at some of the clip's word gaps, and sometimes in its silences. */
function cuts(next: Next, { clip, words }: Pick<Clip, "clip" | "words">): RecordingSpec[] {
  const { mediaRefId, offset, duration } = clip.audioSegment, end = offset + duration;
  const gaps = words.flatMap((w, i) => (i > 0 ? [w.startTime, (words[i - 1].endTime + w.startTime) / 2] : [w.startTime, w.startTime - 0.1])).concat(words.length ? words[words.length - 1].endTime : [], offset + duration * 0.37);
  const at = [...new Set(Array.from({ length: 1 + Math.floor(next() * 4) }, () => oneOf(next, gaps)))].filter((t) => t > offset + 1e-4 && t < end - 1e-4).sort((a, b) => a - b);
  const edges = [offset, ...at, end];
  return edges.slice(1).map((b, i) => ({ mediaRefId, offset: asRef(edges[i]), duration: b - edges[i] }));
}

const from = ({ words }: Pick<Clip, "words">): CarveSource =>
  // the media's words, spelt otherwise than the clip: what is the clip's own must not come from here
  ({ on: "comp", raw: words, wordsOf: () => [], refWords: asSeqWords(words.map((w) => ({ bare: w.word, formatted: w.word.toUpperCase(), trailing: " ~ ", startTime: asSeq(w.startTime), endTime: asSeq(w.endTime) }))) });

// The two long ones with the exactness tier: 116 has clips of every shape they have.
const BACKUPS = [...(WHOLE ? ["112/112", "120/120-full"] : []), "116/116", "120/120-blank", "120/120-sequence-small", "120/120-sequence", "120/120-simple"];

describe.each(["ui-edit", ...BACKUPS])("every clip of %s", (name) => {
  let clips: Clip[];
  const load = async () => (clips ??= clipsOf(name === "ui-edit" ? loadDoc() : await backupDoc(`${name}.debackup`)));

  it("in parts and written out again, or reworded with the words it has, is the same text", async () => {
    let paired = 0;
    for (const { where, clip, paired: words } of await load()) {
      if (!words) continue;
      paired++;
      const text = clip.text.string;
      if (printClipText(clipTextOf(text, words)) !== (text || BLANK) || reword(text, words).trimEnd() !== text.trimEnd()) expect.fail(`${where}: ${text}`);
    }
    if (name !== "120/120-blank") expect(paired).toBeGreaterThan(0);
  });

  it("cut in pieces and joined is the same text, with the same highlights", async () => {
    const next = numbers(1);
    for (const c of await load()) {
      if (!c.paired || c.where.startsWith("transcript")) continue; // a transcript is written whole, never cut
      const specs = cuts(next, c), texts = carveText(from(c), c.clip, specs), old = c.clip.text;
      if (joinTexts(texts) !== (old.string || BLANK)) expect(joinTexts(texts), `${c.where} cut at ${specs.map((s) => s.offset).join(" ")}`).toBe(old.string);
      if (old.attributes?.length) expect(attributesOfPiece(old, joinTexts(texts), "end"), c.where).toEqual(old.attributes);
    }
  });
});

// ─── small texts, with every way the app leaves the ends of one ─────────────

const LEADS = ["", "", "\n", " ", ", ", "— "];
const SEPARATORS = [" ", " ", " ", "\n", " \n", "\n\n", " — ", " ... "];
const ENDINGS = [" ", "\n", " \n", "", " ' "];

type Small = Pick<Clip, "clip" | "words">;
function small(next: Next, ending = oneOf(next, ENDINGS)): Small {
  const n = Math.floor(next() * 6); // none: a clip with nothing said in it
  const words = Array.from({ length: n }, (_, i): AlignmentWord => ({ word: `w${i}`, startTime: asRef(1 + i), endTime: asRef(1.6 + i) }));
  const text = n === 0 ? oneOf(next, [" ", "\n", "  "]) : oneOf(next, LEADS) + words.map((w, i) => (next() < 0.3 ? `“${w.word.toUpperCase()},”` : w.word) + (i < n - 1 ? oneOf(next, SEPARATORS) : ending)).join("");
  const clip = { id: "c", text: { string: text, attributes: [] }, audioSegment: { mediaRefId: "rec", offset: asRef(0.5), duration: n + 1, speed: 1, gain: 1 } } as unknown as Recorded;
  return { clip, words };
}
const span = (a: number, b: number): RecordingSpec => ({ mediaRefId: "rec", offset: asRef(a), duration: b - a });

describe("small texts", () => {
  const each = (check: (next: Next, seed: number) => void) => { for (let seed = 0; seed < 250; seed++) check(numbers(seed), seed); };

  it("cut in pieces and joined is the same text", () => each((next, seed) => {
    const s = small(next), texts = carveText(from(s), s.clip, cuts(next, s));
    expect({ seed, text: joinTexts(texts) }).toEqual({ seed, text: s.clip.text.string });
    expect(texts.slice(1).filter(isBlank).every((t) => t === BLANK)).toBe(true); // the app's blank, never a paragraph of its own
  }));

  it("a piece cut again is the piece cut at once", () => each((next, seed) => {
    const s = small(next), a = 0.5 + next() * 2, b = a + 1 + next() * 2, end = 0.5 + s.words.length + 1;
    if (b >= end) return;
    const [part] = carveText(from(s), s.clip, [span(a, end)]);
    const again = { ...s.clip, text: { string: part, attributes: [] }, audioSegment: { ...s.clip.audioSegment, ...span(a, end) } } as Recorded;
    expect({ seed, text: carveText(from(s), again, [span(a, b)])[0].trimEnd() }).toEqual({ seed, text: carveText(from(s), s.clip, [span(a, b)])[0].trimEnd() });
  }));

  it("joining is associative, and a blank adds nothing, for texts that have their endings", () => each((next, seed) => {
    const [a, b, c] = [0, 0, 0].map(() => small(next, oneOf(next, [" ", "\n", " \n"])).clip.text.string);
    expect({ seed, text: joinTexts([joinTexts([a, b]), c]) }).toEqual({ seed, text: joinTexts([a, joinTexts([b, c])]) });
    if (!isBlank(a)) for (const blank of [" ", "\n"]) expect([joinTexts([a, blank]), joinTexts([blank, a])]).toEqual([a, a]);
  }));

  // The app can leave a text with no ending (139 composition clips of 112). Then a break in the
  // clip after it, which has no words, is its ending (eleven places there), and the order of joining shows.
  it("a text with no ending takes the break after it as its own", () => {
    expect(joinTexts(["so.", "\n", "Yeah "])).toBe("so.\nYeah ");
    expect(joinTexts(["so.", joinTexts(["\n", "Yeah "])])).toBe("so. Yeah ");
    expect(joinTexts(["so.", " "])).toBe("so.");
    expect(joinTexts(["so.", " ", "Yeah "])).toBe("so. Yeah ");
    expect(joinTexts(["drug", ", not very "])).toBe("drug, not very ");
  });

  it("losing its words and getting them back is the same text, but for what stood before them", () => each((next, seed) => {
    const s = small(next, oneOf(next, [" ", "\n", " \n"]));
    const words = pairTextWithAlignment(s.clip.text.string, s.words);
    if (words.length === 0) return;
    const { lead } = clipTextOf(s.clip.text.string, words);
    expect({ seed, text: lead + reword(reword(s.clip.text.string, []), words) }).toEqual({ seed, text: s.clip.text.string });
    expect({ seed, text: reword(s.clip.text.string, words) }).toEqual({ seed, text: s.clip.text.string });
  }));

  // The app's rule for a span that meets one word only (lib/word-slice.ts): half of it is enough, on
  // either side. So the app's text says the word twice there, and ours with it.
  it("but not one word cut in the exact middle: both pieces hold it", () => {
    const words: AlignmentWord[] = [{ word: "um", startTime: asRef(1), endTime: asRef(2) }];
    const clip = { id: "c", text: { string: "Um. ", attributes: [] }, audioSegment: { mediaRefId: "rec", offset: asRef(0.5), duration: 2 } } as unknown as Recorded;
    expect(carveText(from({ words }), clip, [span(0.5, 1.5), span(1.5, 2.5)])).toEqual(["Um. ", "Um. "]);
  });

  it("grown over words after it, its paragraph's end is not left in the middle", () => {
    const words = ["so", "yeah", "right"].map((word, i): AlignmentWord => ({ word, startTime: asRef(1 + i), endTime: asRef(1.6 + i) }));
    const clip = { id: "c", text: { string: "So.\n", attributes: [] }, audioSegment: { mediaRefId: "rec", offset: asRef(0.5), duration: 1.3 } } as unknown as Recorded;
    const theirs = (sep: string): CarveSource => ({ on: "comp", raw: words, wordsOf: () => [], refWords: asSeqWords(words.map((w) => ({ bare: w.word, formatted: w.word, trailing: sep, startTime: asSeq(w.startTime), endTime: asSeq(w.endTime) }))) });
    expect(carveText(theirs(" "), clip, [span(0.5, 3)])).toEqual(["So. yeah "]);
    expect(carveText(theirs("\n"), clip, [span(0.5, 3)])).toEqual(["So.\nyeah\n"]); // the media's words have it too
  });
});

describe("a text short of some of its words", () => {
  const said = (text: string): AlignmentWord[] => text.split(" ").map((word, i) => ({ word, startTime: i, endTime: i + 1 }));
  it.each([
    ["I think", "I think so", "I think so"],
    ["Hello,\n", "hello world", "Hello, world\n"],
    ["Yes - \nNo.\n\n", "yes well no then", "Yes - \nwell No. then\n\n"],
    ["so", "I think so", "I think so"],
    [", and so", "and then so", ", and then so"],
    ["a a", "a b a", "a b a"],
  ])("%j of %j", (text, spoken, filled) => expect(fillIn(text, said(spoken))).toBe(filled));

  it("is not one with a word of its own, or the words in another order", () => {
    expect(fillIn("I thought so", said("I think so"))).toBeUndefined();
    expect(fillIn("so I", said("I think so"))).toBeUndefined();
  });

  it("filled in, pairs with all of them and ends as it did, whichever are missing", () => {
    const words = said("one two three four five");
    for (let gone = 0; gone < 31; gone++) for (const end of ["", " ", "\n", ".\n\n"]) {
      const text = words.filter((_, i) => !(gone & (1 << i))).map((w) => w.word).join(" ") + end;
      const filled = fillIn(text, words) ?? "";
      expect(pairTextWithAlignment(filled, words)).toHaveLength(5);
      expect(endingOf(filled)).toBe(endingOf(text));
    }
  });
});
