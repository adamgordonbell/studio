/**
 * tile.py keeps its work chunk by chunk (python/tile.py `_tile_chunk`): after an edit of the words only the
 * chunk they are in is tiled again, and the labels are the ones a whole run gives.
 *
 * The recording is the "I'm gonna" clip three times over with pauses between, tiled with chunks of a few
 * seconds in place of ten minutes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = [process.env.STUDIO_LABELS_PYTHON, path.join(HERE, "..", "python", ".venv", "bin", "python")].find((p) => p && fs.existsSync(p));
const FIX = path.join(HERE, "fixtures", "snap", "order-im-gonna");

const SCRIPT = `
import sys, os, json
sys.path.insert(0, sys.argv[1])
import numpy as np, soundfile as sf, tile
x, sr = sf.read(sys.argv[2])
gap = np.random.default_rng(1).normal(0, 1e-4, 2 * sr)
long = np.concatenate([x, gap, x, gap, x])
wav = os.path.join(sys.argv[4], "long.wav"); sf.write(wav, long, sr)
one = tile._norm(json.load(open(sys.argv[3]))["words"])
step = (len(x) + len(gap)) / sr
words = [(w, t + k * step, e + k * step) for k in range(3) for (w, t, e) in one]
ran = []
features, chunk = tile.features, tile._tile_chunk
tile.features = lambda *a: ran.append("sound") or features(*a)
def run(ws, use_cache):
    kept = []
    def counted(*a):
        r = chunk(*a); kept.append(r[1]); return r
    tile._tile_chunk = counted
    n = len(ran)
    tiles = tile.tile_file(wav, [{"w": w, "t": t, "e": e} for (w, t, e) in ws], chunk_s=2, use_cache=use_cache)
    return {"tiles": json.loads(json.dumps(tiles)), "kept": kept, "sounds": len(ran) - n}
n = len(one)
edited = [("zebras" if i == n + 1 else w, t, e) for i, (w, t, e) in enumerate(words)]
shorter = [w for i, w in enumerate(words) if i != n + 2]
out = {k: {"kept": run(ws, True), "whole": run(ws, False)} for k, ws in (("first", words), ("again", words), ("respelt", edited), ("removed", shorter))}
for f in os.listdir(tile.CACHE):
    open(os.path.join(tile.CACHE, f), "w").write("cut off")
out["damaged"] = {"kept": run(words, True), "whole": run(words, False)}
def refused(ws, n):
    try:
        tile.tile_file(wav, [{"w": w, "t": t, "e": e} for (w, t, e) in ws], chunk_s=2, use_cache=True, new_sound=n)
        return None
    except tile.NewSound as e:
        return str(e)
run(words, True)
out["asked"] = {"respelt": refused(edited, 0), "elsewhere": None}
for f in os.listdir(tile.CACHE):
    os.remove(os.path.join(tile.CACHE, f))
before = len(ran)
out["asked"]["elsewhere"] = [refused(words, 1), len(ran) - before]
print("OUT" + json.dumps(out))
`;

type Run = { tiles: object[]; kept: boolean[]; sounds: number };
describe.skipIf(!PY)("tiling after an edit of the words [needs python/.venv]", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tile-kept-"));
  let out: Record<string, { kept: Run; whole: Run }>;
  let asked: { respelt: string | null; elsewhere: [string | null, number] };
  beforeAll(() => {
    const said = execFileSync(PY!, ["-c", SCRIPT, path.join(HERE, "..", "python"), `${FIX}.wav`, `${FIX}.words.json`, dir], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, STUDIO_TILE_CACHE: path.join(dir, "cache") } });
    ({ asked, ...out } = JSON.parse(said.slice(said.lastIndexOf("OUT") + 3)));
  }, 60_000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each(["first", "again", "respelt", "removed", "damaged"])("%s: the labels of a whole run", (k) => {
    expect(out[k].kept.tiles.length).toBeGreaterThan(10);
    expect(out[k].kept.tiles).toEqual(out[k].whole.tiles);
  });

  it("told how much new sound it may measure, does what needs less and refuses the rest before any work", () => {
    expect(asked).toEqual({ respelt: null, elsewhere: ["3 of 3 chunks have sound that is not kept", 0] });
  });

  it("does only the chunk that changed, and hears a chunk once", () => {
    expect(out.first.kept.kept).toEqual([false, false, false]);
    expect(out.again.kept).toMatchObject({ kept: [true, true, true], sounds: 0 });
    expect(out.respelt.kept).toMatchObject({ kept: [true, false, true], sounds: 0 });
    expect(out.removed.kept).toMatchObject({ kept: [true, false, true], sounds: 0 });
  });
});
