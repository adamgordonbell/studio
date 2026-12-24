# Helpers Motion Script calls

Programs in Python, Swift and uv scripts that measure or make something for Motion Script. You don't run them by
hand: each one has a wrapper in `src/tools/` (or `src/commands/`) that finds the files, caches the result and reads
the output. Change a helper's output and its wrapper changes with it.

- **Python** (`*.py`) runs in the venv `just setup-python` makes (`.venv`, from `requirements.txt`).
- **Swift** (`*.swift`) uses Apple Vision and Core ML (macOS). `src/lib/swift-helper.ts` compiles each one on first
  use into `~/.cache/studio/bin`, under a hash of its source.
- **uv scripts** (no extension) name their own packages and run with [uv](https://docs.astral.sh/uv/). They are
  optional: a command that needs one says so and carries on without it.

| Helper | Wrapper | Used for |
|--------|---------|----------|
| `generate-face-bounds.py` | `src/store-faces.ts` | Face detection, in every compile (and `motion face-jumps --fps`) |
| `person-matte.swift` | `src/tools/matte.ts` | The person matte of a recording's kept ranges |
| `analyse-onepass.swift` | `src/tools/onepass.ts` | The matte and the mouth track from one decode (Apple silicon) |
| `mouth-track.swift` | `src/tools/mouth.ts` | Lip landmarks for teeth whitening (`teeth:`, [docs/effects.md](../../../docs/effects.md)) |
| `depth-video.swift` | `src/tools/depth-video.ts` | A recording's depth video ([docs/layers.md](../../../docs/layers.md)) |
| `generate-mask.py` | `src/commands/pipeline.ts` | The VP9-alpha foreground for `bg=blur`, Remotion only; the native renderer uses the matte |
| `lightgrade` | `src/tools/grade.ts` | White balance and levels from one frame (`motion grade`); also runs in `.venv` without uv |
| `measure-lipsync.py` | `src/tools/lipsync.ts` | `motion lipsync` |
| `frame-use.py` | `src/tools/frame-use.ts` | `motion frame-use` |
| `activity.py` | `src/tools/activity.ts` | `motion activity` |
| `deck-layout.py` | `src/tools/deck-layout.ts` | `motion deck-layout` and `motion lint` |
| `detect-snaps.py` | `src/commands/qa.ts` | `motion face-jumps` |
| `ocr-text.swift` | `src/tools/ocr.ts` | Text in a frame, for marks that find their target by what it says ([docs/callouts.md](../../../docs/callouts.md)) |
| `person-matte-still.swift` | `src/tools/still-matte.ts` | A photo card's person matte ([docs/photo-cards.md](../../../docs/photo-cards.md)) |
| `clean-plate` | `src/tools/photo-plate.ts` | A photo card's background with the person removed (Gemini, `GEMINI_API_KEY`) |
| `depth-map` | `src/tools/depth-map.ts` | A photo's depth, for a photo card's `depth=map` (Depth Anything V2) |
| `subject-lift.swift` | `src/tools/subject-lift.ts` | An image collage's `look=cutout` ([docs/image-collage.md](../../../docs/image-collage.md)) |
| `collage-surfaces.py` | `src/tools/collage-surfaces.ts` | Where in a room a collage's cut-outs can rest |
| `parallax-plate.py`, `plate-near.py`, `plate-inpaint` | `src/tools/plate.ts` | The room plate for the 2.5D camera move ([docs/parallax.md](../../../docs/parallax.md)); `plate-inpaint` uses Gemini |
| `auphonic-enhance` | `src/commands/audio.ts` | `studio audio`: speech clean-up through [Auphonic](https://auphonic.com) (`AUPHONIC_API_KEY`); also runs by itself (`--help`) |

`src/tools/matte-check.ts` checks the masks the three Vision mattes return (some GPUs return noise).

`blaze_face_short_range.tflite` and `selfie_segmenter.tflite` are the MediaPipe models the Python helpers load (prep's
`plate` and `fill` load the segmenter from here too). `measure-lipsync.py` downloads a third, `face_landmarker.task`,
on first use.

`tests/` holds pytest suites for `parallax-plate.py` and the time labels the frame checks print: `just test-plate`.
