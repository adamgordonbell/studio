import { describe, it, expect } from "vitest";
import { callLLM } from "../../lib/llm-loop";
import { loadPrompts, renderTemplate } from "../../lib/load-prompts";

/**
 * Eval tests for remove-retakes LLM prompts.
 *
 * Exact: small deterministic cases where the expected output is known. (The judge tier and
 * the full-transcript tier went with the recordings they were built on.)
 *
 * All LLM calls are cached in SQLite, so these are fast after first run.
 * Requires ANTHROPIC_API_KEY.
 */

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) throw new Error("ANTHROPIC_API_KEY required for remove-retakes evals");

const prompts = loadPrompts("remove-retakes");

async function runRemoveRetakes(text: string): Promise<string> {
  const result = await callLLM(apiKey!, {
    system: prompts.fix.system,
    prompt: renderTemplate(prompts.fix.user, { text }),
    model: "claude-sonnet-4-6",
  });
  expect(result?.text).toBeTruthy();
  return result!.text!;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Strip ~~ markers, return the plain text */
function strip(text: string): string {
  return text.replace(/~~/g, "");
}

/** Normalize whitespace for comparison */
function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Check that stripping ~~ gives back the original (text preservation) */
function expectPreserved(original: string, edited: string): void {
  expect(norm(strip(edited))).toBe(norm(original));
}

/** Parse paragraphs from blank-line-separated markdown */
function parseParagraphs(text: string): string[] {
  return text
    .split(/\n\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Check whether a paragraph is struck (wrapped in ~~) */
function isStruck(paragraph: string): boolean {
  const s = paragraph.trim();
  return s.startsWith("~~") && s.endsWith("~~");
}

// ─── Tier 1: Exact output ─────────────────────────────────────────────────────

describe("remove-retakes: exact", () => {
  const exact: { name: string; input: string; expectedStruck: boolean[] }[] = [
    {
      name: "simple two-take — earlier struck, later kept",
      input: [
        "So the way this works is you deploy it and then you um you set it up on your machine",
        "",
        "So the way this works is you deploy it and then you configure it on your machine",
      ].join("\n"),
      expectedStruck: [true, false],
    },
    {
      name: '"Let\'s try again" verbal cue struck',
      input: [
        "And that means we can run it locally which is pretty cool",
        "",
        "Let's try again",
        "",
        "And that means we can run it locally on our own infrastructure which gives us full control",
      ].join("\n"),
      expectedStruck: [true, true, false],
    },
    {
      name: "no retakes — different content preserved",
      input: [
        "The API server validates and persists resource state",
        "",
        "Controllers watch for changes and reconcile actual state with desired state",
      ].join("\n"),
      expectedStruck: [false, false],
    },
    {
      name: "orphan fragment struck",
      input: [
        "I just set it up on an EC2 instance with a GPU",
        "",
        "of",
        "",
        "Now I wanna see how the other model handles the same challenge",
      ].join("\n"),
      expectedStruck: [false, true, false],
    },
  ];

  for (const c of exact) {
    it(
      c.name,
      async () => {
        const result = await runRemoveRetakes(c.input);

        // Always check text preservation
        expectPreserved(c.input, result);

        // Check each paragraph's struck status
        const paragraphs = parseParagraphs(result);
        expect(paragraphs.length).toBe(c.expectedStruck.length);
        for (let i = 0; i < c.expectedStruck.length; i++) {
          const struck = isStruck(paragraphs[i]);
          expect(
            struck,
            `Paragraph ${i} ("${paragraphs[i].slice(0, 50)}...") should be ${c.expectedStruck[i] ? "struck" : "kept"} but was ${struck ? "struck" : "kept"}`,
          ).toBe(c.expectedStruck[i]);
        }
      },
      60_000,
    );
  }
});
