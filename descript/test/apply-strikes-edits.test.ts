/**
 * apply-strikes-edits.test.ts — the generic composition strike round trip:
 * buildStrikeMarkdown → (external ~~strikes~~, here a stop-word regex) →
 * computeApplyStrikesEdits → applyEdits. The prompt-agnostic path retake
 * removal ships on; complements
 * test/clean-transcript-deterministic.test.ts which pins the underlying
 * toMappedSegments/diffStrikethrough pipeline directly.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { buildStrikeMarkdown, computeApplyStrikesEdits } from "../lib/apply-strikes-edits";
import { extractWords } from "../lib/text/formatted-word";
import type { ResolvedProject } from "../lib/types";

const STRIKE_WORDS = /\b(um|uh|like|so|well|actually)\b/gi;

let project: ResolvedProject;

beforeAll(async () => {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence.debackup"));
  const zip = await JSZip.loadAsync(buf);
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const p = resolveProject(doc);
  const { edits } = computeCreateCompositionEdits(p, { compositionName: "test-comp" });
  project = applyEdits(p, edits);
});

describe("apply-strikes round trip", () => {
  it("dump → strike stop words → apply: blocked taus, words preserved, none skipped", () => {
    const { markdown, stats: dumpStats } = buildStrikeMarkdown(project, { compositionName: "test-comp" });
    expect(dumpStats.words).toBeGreaterThan(0);
    expect(markdown).toContain(" ");

    const struck = markdown.replace(STRIKE_WORDS, "~~$1~~");
    expect(struck).toContain("~~");

    const { edits, stats } = computeApplyStrikesEdits(project, {
      compositionName: "test-comp",
      struckMarkdown: struck,
    });

    expect(stats.wordsIn).toBe(stats.wordsComp); // only markers added
    expect(stats.strikeRegions).toBeGreaterThan(0);
    expect(stats.skipped).toEqual([]);
    expect(stats.tausEdited).toBe(edits.length);
    expect(stats.blockedWords).toBeGreaterThan(0);
    expect(stats.blockedSeconds).toBeGreaterThan(0);

    const result = applyEdits(project, edits);
    const comp = result.doc.compositions!.find((c: { name?: string }) => c.name === "test-comp")!;
    const taus = comp.timeline.superTau.taus;

    const blocked = taus.filter((t: { isBlocked?: boolean }) => t.isBlocked);
    expect(blocked.length).toBeGreaterThan(0);
    for (const t of blocked) {
      const words = extractWords(t.text.string);
      expect(
        words.some((w: string) => ["um", "uh", "like", "so", "well", "actually"].includes(w)),
        `blocked tau "${t.text.string.trim()}" should contain a struck word`,
      ).toBe(true);
    }

    // No words lost: blocked words stay in the comp text, just marked blocked
    const before = project.compositions.find((c) => c.composition.name === "test-comp")!;
    const wordsBefore = before.taus.flatMap((t) => extractWords(t.text.string)).length;
    const wordsAfter = taus.flatMap((t: { text: { string: string } }) => extractWords(t.text.string)).length;
    expect(wordsAfter).toBe(wordsBefore);
  });

  it("a struck file with no strikes is a no-op", () => {
    const { markdown } = buildStrikeMarkdown(project, { compositionName: "test-comp" });
    const { edits, stats } = computeApplyStrikesEdits(project, {
      compositionName: "test-comp",
      struckMarkdown: markdown,
    });
    expect(edits).toEqual([]);
    expect(stats.strikeRegions).toBe(0);
    expect(stats.tausEdited).toBe(0);
  });

  it("word drift is reported as skipped, never misapplied", () => {
    const { markdown } = buildStrikeMarkdown(project, { compositionName: "test-comp" });
    // Change one word into two (breaks the word-count walk) AND add a strike
    const words = markdown.split(" ");
    const idx = words.findIndex((w) => /^[a-z]{4,}$/i.test(w));
    words[idx] = "two words";
    const drifted = words.join(" ").replace(STRIKE_WORDS, "~~$1~~");

    const { stats } = computeApplyStrikesEdits(project, {
      compositionName: "test-comp",
      struckMarkdown: drifted,
    });
    expect(stats.wordsIn).not.toBe(stats.wordsComp);
    expect(stats.skipped.length).toBeGreaterThan(0);
    expect(stats.skipped[0].reason).toContain("word drift");
  });

  it("unknown composition throws with available names", () => {
    expect(() => buildStrikeMarkdown(project, { compositionName: "nope-not-here" })).toThrow(/Available/);
  });
});
