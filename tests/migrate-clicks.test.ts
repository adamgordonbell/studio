// motion migrate-clicks (src/tools/migrate-clicks.ts): bold phrases that clicked a deck become italic, and the real
// compile must give the deck the same clicks before and after.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compileDeckClicks } from "../src/pipeline";
import { boldClicksToItalic, clickDiffs, migrateClicks, MigrateClicksError } from "../src/tools/migrate-clicks";

const SAY = "So Alice is on the site and she clicks buy now . Then the order goes to the warehouse";

/** A project with a host video (not on disk: compile carries on without it), a deck and a transcript */
function project(script: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "migrate-clicks-"));
  writeFileSync(
    path.join(dir, "slides.md"),
    "---\nname: shop\nclicks: 3\n---\n\n# Shop\n\n---\nname: order\nclicks: 2\n---\n\n# Order\n",
  );
  mkdirSync(path.join(dir, "out"));
  const words = SAY.split(" ").filter((w) => w !== ".");
  writeFileSync(
    path.join(dir, "out", "transcript.json"),
    JSON.stringify(
      words.map((text, i) => ({ text, startMs: 1000 + i * 600, endMs: 1500 + i * 600, timestampMs: 0, confidence: 1 })),
    ),
  );
  writeFileSync(path.join(dir, "script.md"), script);
  return path.join(dir, "script.md");
}

const HEADER = "VIDEO host host.mp4\nVIDEO deck slides.md\n\n";
const SCRIPT =
  HEADER +
  "So **Alice** is on the **site** and she **clicks** buy now.\n> [1]: slide shop\n\n" +
  "Then the **order** goes to the **warehouse**\n> [1]: slide order\n> [2]: jump\n";

describe("migrate-clicks", () => {
  it("turns each bold phrase that clicked into italic, and the real compile clicks the deck at the same times", () => {
    const file = project(SCRIPT);
    const quiet = console.log;
    console.log = () => undefined;
    try {
      const r = migrateClicks(SCRIPT, (text, rule) => compileDeckClicks(file, text, rule));
      expect(r.script).toBe(
        HEADER +
          "So **Alice** is on the _site_ and she _clicks_ buy now.\n> [1]: slide shop\n\n" +
          "Then the **order** goes to the **warehouse**\n> [1]: slide order\n> [2]: jump\n",
      );
      expect(r.converted).toEqual([
        { line: 4, word: "site" },
        { line: 4, word: "clicks" },
      ]);
      expect(r.diffs).toEqual([]);
      expect(r.states.deck).toBeGreaterThan(3);
    } finally {
      console.log = quiet;
    }
  });

  it("refuses when the deck's clicks would move, saying where", () => {
    const file = project(SCRIPT);
    const quiet = console.log;
    console.log = () => undefined;
    try {
      // a compiler whose new rule drops the italic clicks: the script would lose them
      const r = migrateClicks(SCRIPT, (text, rule) =>
        compileDeckClicks(file, rule.sceneRule === "italic" ? text.replace(/_/g, "") : text, rule),
      );
      expect(r.diffs.length).toBeGreaterThan(0);
      expect(r.diffs[0]).toMatch(/^deck deck, state \d: was 1:1 at [\d.]+s, now /);
    } finally {
      console.log = quiet;
    }
  });

  it("compares click times to the frame", () => {
    const at = (ms: number) => ({
      deckClicks: {
        d: [
          { atMs: 0, slide: 1, click: 0 },
          { atMs: ms, slide: 1, click: 1 },
        ],
      },
    });
    expect(clickDiffs(at(1000), at(1033))).toEqual([]);
    expect(clickDiffs(at(1000), at(1040))).toEqual(["deck d, state 2: was 1:1 at 1.000s, now 1:1 at 1.040s"]);
  });

  it("converts a range phrase by its first word", () => {
    const script = HEADER + "So **Alice is on** the **site**\n> [2]: slide shop\n";
    expect(boldClicksToItalic(script, [{ row: 0, anchor: 1, word: "Alice is on" }]).script).toBe(
      HEADER + "So _Alice is on_ the **site**\n> [2]: slide shop\n",
    );
  });

  it("won't convert an anchor that isn't the bold phrase the compile clicked on", () => {
    expect(() => boldClicksToItalic(SCRIPT, [{ row: 0, anchor: 2, word: "Alice" }])).toThrow(MigrateClicksError);
  });
});
