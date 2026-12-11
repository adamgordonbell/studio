/**
 * Deterministic clean-transcript pipeline test — no LLM.
 *
 * Tests the full pipeline: toMappedSegments → manual strikethrough →
 * diffStrikethrough → applyEdits. Uses a hardcoded stop-word list
 * instead of an LLM to add ~~ markers.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { toMappedSegments } from "../lib/script-convert";
import { scriptToMarkdown, markdownToScript } from "../lib/script";
import { diffStrikethrough } from "../lib/strikethrough-edits";
import { extractWords } from "../lib/text/formatted-word";


// ─── Stop-word transform (deterministic, no LLM) ────────────────────────────

/** Common filler words to mark with strikethrough. */
const STOP_WORDS = new Set([
  "um", "uh", "like", "you know", "i mean", "right", "so", "well",
  "actually", "basically", "literally",
]);

/**
 * Add ~~ strikethrough around stop words in markdown text.
 * Deterministic replacement — no LLM needed.
 */
function strikethroughStopWords(markdown: string): { markdown: string; strikeCount: number } {
  let result = markdown;
  let strikeCount = 0;

  // Match whole words only (case-insensitive)
  for (const word of STOP_WORDS) {
    const pattern = new RegExp(`\\b(${word})\\b`, "gi");
    const matches = result.match(pattern);
    if (matches) {
      result = result.replace(pattern, "~~$1~~");
      strikeCount += matches.length;
    }
  }

  return { markdown: result, strikeCount };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function loadDoc() {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence.debackup"));
  const zip = await JSZip.loadAsync(buf);
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("clean-transcript: deterministic stop-word pipeline", () => {
  it("full pipeline: create composition → strikethrough stop words → diffStrikethrough → applyEdits", async () => {
    const doc = await loadDoc();
    let project = resolveProject(doc);

    // Create composition
    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-comp" });
    project = applyEdits(project, createEdits);

    const comp = project.compositions.find(c => c.composition.name === "test-comp")!;

    // Build mapped segments (this is where speaker labels get stripped)
    const mapped = toMappedSegments(comp, project.sequences, project.voiceMap);

    // Single-speaker optimization (same as clean-transcript-edits does)
    const speakers = new Set(
      mapped.map(m => m.segment).filter(s => s.type === "speech" && s.speaker).map(s => s.speaker),
    );
    if (speakers.size === 1) {
      for (const m of mapped) {
        if (m.segment.type === "speech") delete m.segment.speaker;
      }
    }

    const script = { segments: mapped.map(m => m.segment) };
    const markdown = scriptToMarkdown(script);

    // Verify no speaker labels leaked into text
    expect(markdown).not.toMatch(/^adam-5min:/m);
    expect(markdown).not.toMatch(/^kate-5min:/m);

    // Apply deterministic stop-word strikethrough
    const { markdown: edited, strikeCount } = strikethroughStopWords(markdown);
    expect(strikeCount).toBeGreaterThan(0);

    // Parse back and diff
    const editedScript = markdownToScript(edited);
    const edits = diffStrikethrough(mapped, editedScript.segments, project.sequenceWordsById);

    expect(edits.length).toBeGreaterThan(0);

    // All edits should be replaceTau
    for (const edit of edits) {
      expect(edit.type).toBe("replaceTau");
      if (edit.type !== "replaceTau") continue;
      expect(edit.newTaus.length).toBeGreaterThanOrEqual(2); // at least: kept + blocked
    }

    // Apply edits
    const result = applyEdits(project, edits);
    const resultComp = result.doc.compositions.find((c: { name?: string }) => c.name === "test-comp")!;
    const taus = resultComp.timeline.superTau.taus;

    // Should have more taus than before (splits at stop-word boundaries)
    expect(taus.length).toBeGreaterThan(1);

    // Some taus should be blocked (the stop words)
    const blocked = taus.filter((t: { isBlocked?: boolean }) => t.isBlocked);
    expect(blocked.length).toBeGreaterThan(0);

    // Blocked taus should contain stop words
    const STOP_WORDS_FLAT = new Set(
      [...STOP_WORDS].flatMap(w => w.split(/\s+/).map(s => s.toLowerCase())),
    );
    for (const t of blocked) {
      const words = extractWords(t.text.string);
      const hasStop = words.some((w: string) => STOP_WORDS_FLAT.has(w));
      expect(hasStop, `blocked tau "${t.text.string.trim()}" should contain a stop word`).toBe(true);
    }

    // Total transcript word count should be preserved (no words lost). Compare the
    // source segment texts, NOT the labeled markdown: a combined multi-voice tau is
    // split into one segment per speaker turn, so the markdown carries a "> Speaker:"
    // label per turn — chrome that never lands in tau text. Counting the labeled
    // markdown would spuriously expect those label tokens back.
    const wordsBefore = script.segments
      .filter((s: { type: string }) => s.type === "speech")
      .flatMap((s: { text: string }) => extractWords(s.text));
    const wordsAfter = taus.map((t: { text: { string: string } }) => extractWords(t.text.string)).flat();
    expect(wordsAfter.length).toBe(wordsBefore.length);
  });
});
