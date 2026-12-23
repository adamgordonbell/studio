import { describe, it, expect } from "vitest";
import { findPassagesByLlm } from "../../lib/build/llm-match";

// Live LLM calls on a cache miss — skipped without a key.
const apiKey = process.env.ANTHROPIC_API_KEY;

// ─── Interface ───────────────────────────────────────────────────────────────

/**
 * Given a single draft quote and the full recording transcript,
 * return matching transcript passages, or null if not in the recording.
 */
export type MatchQuote = (draftText: string, transcript: string) => Promise<string[] | null>;

// Tests only care about the returned passages, not the inner-tier path tag.
const matcher = async (q: string, t: string) => (await findPassagesByLlm(q, { transcript: t })).passages;

// ─── Filler/repetition cleanup tolerance ─────────────────────────────────────
//
// The draft is a polished version of what was spoken. The transcript has
// stutters, false starts, and fillers ("bring, bring"; "I, I"; "um"; "uh").
// When a draft segment cleans those up, the matcher must still find the same
// utterance — it should NOT return NONE just because the cleaned phrase isn't
// a verbatim substring of the messy transcript.
//
// All cases below are derived from real ep121 draft2 NONE failures.

describe.skipIf(!apiKey)("matchQuote: filler cleanup tolerance [needs ANTHROPIC_API_KEY]", { timeout: 30_000 }, () => {
  it("matches when transcript has a doubled word the draft removed", async () => {
    const draft = "We gotta bring receipts.";
    const transcript =
      "yeah look at this whole situation here we gotta bring, bring receipts is what I always say to people who try to argue without evidence on these tech questions";
    const result = await matcher(draft, transcript);
    expect(result).not.toBeNull();
    // The returned passage should be a transcript-verbatim run that covers the draft content
    expect(result![0].toLowerCase()).toContain("we gotta bring");
    expect(result![0].toLowerCase()).toContain("receipts");
  });

  it("matches when transcript has a false-start the draft removed (same tail)", async () => {
    const draft = "I feel like it's false.";
    const transcript =
      "so honestly when I look at the whole situation um I, I feel like it's false based on what we've seen so far in the data";
    const result = await matcher(draft, transcript);
    expect(result).not.toBeNull();
    expect(result![0].toLowerCase()).toContain("feel like it's false");
  });

  it("matches when transcript has a false-start with a different tail", async () => {
    const draft = "There's an interest in increasing their business.";
    const transcript =
      "yeah looking at this from their perspective I mean obviously there's a, there's an interest in increasing their business that's why they're pushing this so hard right";
    const result = await matcher(draft, transcript);
    expect(result).not.toBeNull();
    expect(result![0].toLowerCase()).toContain("interest in increasing their business");
  });

  it("matches when transcript has mid-sentence umm/uh fillers the draft removed", async () => {
    const draft = "The model is fast and accurate on this benchmark.";
    const transcript =
      "so what I found is that the model is um fast and uh accurate on this benchmark which surprised me honestly";
    const result = await matcher(draft, transcript);
    expect(result).not.toBeNull();
    expect(result![0].toLowerCase()).toContain("fast");
    expect(result![0].toLowerCase()).toContain("accurate");
    expect(result![0].toLowerCase()).toContain("benchmark");
  });

  it("still returns NONE when the content was never spoken (negative control)", async () => {
    // Draft talks about Mistral; transcript only mentions GLM and Qwen.
    // Cleanup tolerance shouldn't bleed into matching unspoken content.
    const draft = "Mistral is the best model for this kind of task.";
    const transcript =
      "I tried GLM four seven and then I switched to Qwen three coder and they performed pretty differently on the same prompt";
    const result = await matcher(draft, transcript);
    expect(result).toBeNull();
  });
});
