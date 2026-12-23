/**
 * tile.py keeps the transcript's word order.
 *
 * The labeller places most words by a monotonic burst assignment, but its side paths
 * (soft-word rescue, isolated, orphan swallow) each place one word on a local burst
 * without looking at its neighbours. Up to tile-v12 a word could land ahead of the word
 * before it; the output was then sorted by start time, so the pair came out reversed
 * ("I'm gonna" → "gonna", "I'm") and the loser was often squeezed to zero length.
 * ep122 had 33 such pairs. tile-v13 reconciles those spans in transcript order.
 *
 * The fixture is the real "I'm gonna" clip. It is sample-exact on purpose: the same
 * audio cut 5 ms earlier does not reproduce.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = path.join(HERE, "..", "python", ".venv", "bin", "python");
const FIX = path.join(HERE, "fixtures", "snap");
const WAV = path.join(FIX, "order-im-gonna.wav");
const WORDS = path.join(FIX, "order-im-gonna.words.json");

const SCRIPT = `
import sys, json
sys.path.insert(0, sys.argv[1])
import tile
d = json.load(open(sys.argv[3]))
tiles = tile.tile_audio(sys.argv[2], d["words"])
print("TILES" + json.dumps(tiles))
`;

// Only where the environment is already made: a unit run never downloads torch to get here.
describe.skipIf(!fs.existsSync(PY))("tile.py word order [needs python/.venv]", () => {
  const out = fs.existsSync(PY)
    ? execFileSync(PY, ["-c", SCRIPT, path.join(HERE, "..", "python"), WAV, WORDS], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    : "TILES[]";
  const tiles = JSON.parse(out.slice(out.lastIndexOf("TILES") + 5)) as { kind: string; w: string; start: number; end: number }[];
  const words = tiles.filter((t) => t.kind === "word");
  const expected = (JSON.parse(fs.readFileSync(WORDS, "utf8")).words as { w: string }[]).map((w) => w.w);

  it("emits the words in transcript order", () => {
    expect(words.map((t) => t.w)).toEqual(expected);
  });

  it("gives both words of the reconciled pair a real span", () => {
    const i = expected.indexOf("gonna");
    for (const t of [words[i - 1], words[i]]) expect(t.end - t.start).toBeGreaterThan(0.05);
    expect(words[i - 1].w).toBe("I'm");
    expect(words[i - 1].end).toBeLessThanOrEqual(words[i].start + 1e-6);
  });

  it("is still a complete, non-overlapping cover", () => {
    for (let k = 1; k < tiles.length; k++) expect(Math.abs(tiles[k].start - tiles[k - 1].end)).toBeLessThan(1e-6);
  });
});
