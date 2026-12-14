# scripts

Three kinds of thing live here: Prep, helpers that Motion Script calls, and two uv scripts. The Python ones run in the venv `just setup-python` makes (`.venv`, from `requirements.txt`).

## Prep

Fixes to raw footage before it is cut. Run through `just prep <command>`; `just prep` alone prints the commands with their options.

| Command | Script | What it does |
|---------|--------|--------------|
| `auto-edit`, `export-timeline`, `render-timeline` | `prep-cli.sh`, `auto-edit.sh` | Cut silence from a recording with [auto-editor](https://github.com/WyattBlue/auto-editor), which has to be on `PATH` |
| `apply-timeline` | `apply-timeline.py` | Apply one file's auto-editor timeline to another source |
| `patch` | `patch.py` | Splice a re-exported segment into a cut video |
| `whiten` | `grade-whiten.py` | Grade and whiten teeth in one pass |
| `lut` | `apply-lut.py` | Apply a colour LUT (`.cube`) at an intensity |
| `plate` | `bg-plate.py` | A person-free plate of the room, a panorama when the camera moved |
| `fill` | `bg-fill.py` | Remove a mic or stand from a locked-off shot, filled from a plate |
| `headroom` | `prep-headroom.py`, `headroom.py` | A head the frame clips: the recording on a taller canvas, the cap drawn into the new rows ([docs/headroom.md](../docs/headroom.md)) |

`plate` and `fill` are written up in [docs/background-plates.md](../docs/background-plates.md).

## Helpers Motion Script calls

Not run by hand. Each is behind a `motion` command, which finds the files, caches the result and reads the output.

| Script | Called for |
|--------|------------|
| `generate-face-bounds.py` | Face detection, in every compile (and `motion face-jumps --fps` for a finer pass) |
| `generate-mask.py` | The foreground mask (the person with a transparent background), in compile when the script uses `bg=blur` |
| `grade-whiten.py` | Regrading a take that was graded only over its cut, when the cut moves outside it (also `prep whiten`) |
| `prep-headroom.py` | The same for a take given headroom over its cut (`OUTPUT.keeps.json` names the script; also `prep headroom`) |
| `measure-lipsync.py` | `motion lipsync` |
| `frame-use.py` | `motion frame-use` |
| `activity.py` | `motion activity` |
| `deck-layout.py` | `motion deck-layout` and `motion lint` |
| `detect-snaps.py` | `motion face-jumps` |

`blaze_face_short_range.tflite` and `selfie_segmenter.tflite` are the MediaPipe models these load. `grade-whiten.py` and `measure-lipsync.py` download a third, `face_landmarker.task`, on first use.

## uv scripts

Both name their own packages and run with [uv](https://docs.astral.sh/uv/). They are optional: a command that needs one says so and carries on without it.

- `lightgrade`: white balance and levels measured from one frame, as an ffmpeg filter. `motion grade` and `prep whiten` use it. It also runs in `.venv` when uv is not installed.
- `auphonic-enhance`: speech clean-up through [Auphonic](https://auphonic.com). `studio audio` runs it; it also works on its own (`scripts/auphonic-enhance --help`). Needs `AUPHONIC_API_KEY`.

## Others

- `quality-bench.py`, with `quality-stills.ts`: measures how much picture the pipeline loses against a near-lossless reference. Run by hand, on a quality-test project of your own (`--fixture`).
- `detect-pip.py`: finds a picture-in-picture region in a screen recording. Run by hand; nothing calls it.
- `scroll-capture.ts`: records a page scrolling, to a video. Run by hand; nothing calls it.
- `native-parity.ts`, with `native-parity-compare.py`: compares a native renderer with Remotion on sample frames of every real project's locked compositions. Run by hand ([docs/native-renderer-parity.md](../docs/native-renderer-parity.md)).
