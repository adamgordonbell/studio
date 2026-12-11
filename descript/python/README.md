# Word-boundary eval tools

Dev tools for measuring how well the tiler and other aligners place word edges, against
labels you drag by ear. They run on an **eval set of your own clips**; none ships with the
repo (the one clip under `test/fixtures/snap/` belongs to `test/tile-word-order.test.ts`).
Background: `docs/word-boundary-tiling.md`.

## The eval set

A directory you own, anywhere on disk:

```
<dir>/
  <clip>.wav                 # a short mono clip (a few seconds to a minute)
  <clip>.json                # its transcript marks: {"words": [{"w", "t", "e"}], "windowStart": <s in the source>}
  golden/<clip>.json         # your labels, written by label_ui.py
  golden/.<tool>-dump.json   # cached tool outputs (elevenlabs_fetch.py and others)
```

Point the tools at it with `--dir <dir>` or `SNAP_EVAL_DIR=<dir>`. With neither set they stop
and say so.

## Running

From `descript/`, with the Python env the tiler uses (`python/.venv`: numpy, scipy, soundfile,
torch, torchaudio):

```bash
export SNAP_EVAL_DIR=~/clips/word-bounds

# 1. Label: drag each word's edges in the browser, save. Writes golden/<clip>.json.
python/.venv/bin/python python/label_ui.py            # http://localhost:8799/
#    Optional wider context around a clip, cut from the full source track with ffmpeg.
#    A clip whose filename contains NAME uses that track:
python/.venv/bin/python python/label_ui.py --source host=~/audio/host.wav --source guest=~/audio/guest.wav

# 2. Score every tool against the labels.
python/.venv/bin/python python/eval_bounds.py
python/.venv/bin/python python/eval_bounds.py --clip <clip> --json report.json

# 3. Optional extra columns: ElevenLabs Scribe + forced alignment (needs ELEVENLABS_API_KEY).
python/.venv/bin/python python/elevenlabs_fetch.py
```

`find_tile_misses.py` is the harvesting step. It reads a tiled project's `.labels/` (not the
eval set), ranks the words where the tiles and the transcript disagree, and so tells you
which stretches are worth cutting into new clips:

```bash
python/.venv/bin/python python/find_tile_misses.py --disagree
```

`eval_bounds.py --anchors` scores only the clips named in its `ANCHORS` list; edit that list
to name a few simple clips from your own set.
