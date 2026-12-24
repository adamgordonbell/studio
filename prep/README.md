# Prep

Fixes to raw footage before it is cut. Each one writes a new file and never rewrites the source. Run them with
`just prep <command>`; `just prep` alone prints the commands and their options. The Python ones run in the venv
`just setup-python` makes.

| Command | Script | What it does |
|---------|--------|--------------|
| `patch` | `patch.py` | Splice a re-exported segment into a video. `--simple` finds where it goes by audio correlation; the timeline mode goes through an auto-editor timeline (auto-editor on `PATH`) |
| `headroom` | `prep-headroom.py`, `headroom.py` | A head the frame clips: the recording on a taller canvas, the cap drawn into the new rows ([docs/headroom.md](../docs/headroom.md)) |
| `plate` | `bg-plate.py` | A person-free plate of the room; a panorama when the camera moved |
| `fill` | `bg-fill.py` | Remove a mic or stand from a locked-off shot, filled from a plate |
| `outpaint` | `outpaint` | A photo card's photo extended past its edges by Gemini: candidates, masks and a sheet to pick from ([docs/photo-cards.md](../docs/photo-cards.md)) |

`plate` and `fill` are written up in [docs/background-plates.md](../docs/background-plates.md).

`prep-cli.sh` is the dispatcher behind `just prep`.

A take processed with `--keep` (only the cut's frames) carries `<file>.keeps.json`. When the cut grows past what was
processed, compile replays the recorded command (`ensureKeepCoverage` in `src/commands/pipeline.ts`).

## Retired

- `whiten` and `lut` baked teeth whitening and a LUT into a re-encoded file. The renderer draws both now:
  `teeth:` and `grade: { lut: … }` ([docs/effects.md](../docs/effects.md)).
- `auto-edit`, `export-timeline`, `apply-timeline` and `render-timeline` cut silence with auto-editor. That cut
  is done in Descript now (`just descript edit silence`).

`tests/` holds the headroom pytest suite: `just test-plate`.
