set positional-arguments

# Studio: Motion Script, the Descript toolkit, Prep and the render box, run from this checkout

# === Setup ===

setup:
    npm install
    cd descript && npm install
    cd deck && npm install
    npx lefthook install

# The Python side (src/tools/helpers/*.py and prep/*.py: face detection, masks, lip sync, frame use): a venv at .venv
# Python 3.12: MediaPipe has no wheel for Intel Macs on 3.13 (requirements.txt). uv fetches a 3.12 when there is
# none; without uv, python3.12 has to be installed. Ends by importing every package, so a venv that is missing
# one fails here and not in the middle of a compile. The import reaches the submodules the scripts load too:
# macOS checks each new native library the first time it loads (XProtect), about a minute for scipy.signal
# alone on an M5 Pro, and that wait belongs here, not in the first `motion lipsync` (85 s against 6 s warm).
setup-python:
    #!/usr/bin/env bash
    set -euo pipefail
    if command -v uv >/dev/null; then
      uv venv --quiet --clear --seed --python 3.12 .venv
      uv pip install --quiet --python .venv/bin/python -r requirements.txt
    else
      py=$(command -v python3.12) || { echo "setup-python: needs uv (https://docs.astral.sh/uv/) or python3.12" >&2; exit 1; }
      "$py" -m venv --clear .venv
      .venv/bin/pip install -q -r requirements.txt
    fi
    .venv/bin/python -c "import cv2, mediapipe, mediapipe.tasks.python.vision, numpy, PIL, scipy, scipy.io, scipy.ndimage, scipy.signal, scipy.sparse; print('setup-python: .venv ready (Python', __import__('sys').version.split()[0] + ', mediapipe', mediapipe.__version__ + ')')"

typecheck:
    npx tsc --noEmit
    cd descript && npx tsc --noEmit

test: && test-audio test-episode-format test-plate
    npx vitest run

# The audio tools' tests (audio/tests, pytest through uv, ~10 s). Without uv they are skipped, with a line saying
# so; the ones that encode skip without ffmpeg. Extra args go to pytest.
test-audio *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v uv >/dev/null || { echo "test-audio: skipped, uv is not installed (https://docs.astral.sh/uv/)"; exit 0; }
    uv run --quiet --with pytest --with numpy --with scipy --with soundfile pytest -q -p no:cacheprovider audio/tests "$@"

# The Python helpers' and prep's tests (src/tools/helpers/tests, prep/tests; pytest through uv, a few seconds): synthetic frames, no media.
# Without uv they are skipped, with a line saying so. Extra args go to pytest.
test-plate *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v uv >/dev/null || { echo "test-plate: skipped, uv is not installed (https://docs.astral.sh/uv/)"; exit 0; }
    uv run --quiet --python ">=3.11,<3.13" --with pytest --with "numpy<2.3" --with opencv-python-headless==4.10.0.84 pytest -q -p no:cacheprovider src/tools/helpers/tests prep/tests "$@"

# The episode-format parser's tests (episode-format/tests, pytest through uv, ~10 s). Without uv they are skipped,
# with a line saying so. Extra args go to pytest.
test-episode-format *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v uv >/dev/null || { echo "test-episode-format: skipped, uv is not installed (https://docs.astral.sh/uv/)"; exit 0; }
    cd episode-format && uv run --quiet pytest -q -p no:cacheprovider "$@"

# The deck capture test: builds and captures fixtures/deck-capture with Slidev and a browser (~30 s). Run it after
# upgrading Slidev, Vue or Playwright. `just test-deck --update` rewrites its reference frames.
test-deck *ARGS:
    DECK_CAPTURE={{ if ARGS == "--update" { "update" } else { "1" } }} env -u NODE_OPTIONS npx vitest run tests/deck-capture.test.ts

# Every example and fixture script, compiled and held to its committed lock/<script>.composition.json (a few seconds
# when the caches are warm). Skips, by name, the ones whose footage is not pulled. `--update` keeps the new locks.
test-examples *ARGS:
    EXAMPLES={{ if ARGS == "--update" { "update" } else { "1" } }} npx vitest run tests/examples.test.ts

# FST editor browser suites, OFFLINE: one `fst-serve --offline` per worker on a saved project fixture, reset before
# every test (descript/docs/fst-offline-plan.md). ~2 min. No Descript calls. Extra args go to Playwright.
test-fst *ARGS:
    cd descript && env -u NODE_OPTIONS npx playwright test "$@"

# The few FST checks that must reach real Descript (commit + undo on the project DESCRIPT_FIXTURE_PROJECT names). On demand.
# Resets the fixture project itself if it has drifted.
test-fst-live *ARGS:
    cd descript && env -u NODE_OPTIONS npx playwright test -c playwright.live.config.ts "$@"

generate-parser:
    npx peggy --format es -o src/compiler/grammar/msm-parser.js src/compiler/grammar/msm.peggy

compile-check:
    npx tsx src/compile-check.ts

# The performance benchmark: named cases on copies of the public examples, timed with their trace stages
# (docs/performance-baselines.md). `--quick` a few minutes, `--only a,b`, `--list`. Results in out/bench/.
bench *ARGS:
    ./scripts/bench.sh "$@"

# === Motion Script ===
# Run `just motion` for subcommands

# Onboard new video (requires Whisper + Claude API). `example` is a name under examples/
# or a path to a project folder anywhere (absolute, or ~/...).
init example video="host.mp4" *EXTRA:
    #!/usr/bin/env bash
    set -euo pipefail
    case "{{example}}" in /*|~*) dir="{{example}}" ;; *) dir="examples/{{example}}" ;; esac
    dir="${dir/#\~/$HOME}"
    npx tsx src/compiler/init.ts "$dir/{{video}}" {{EXTRA}}

# Pipeline, rendering, visual QA, debug
motion *ARGS:
    node_modules/.bin/tsx src/cli.ts "$@"

# Render on the EC2 render box instead of this machine (render-box/README.md):
#   just box up · just box render <cut> --4k → <cut>/out/<cut>-4k.mp4 · just box status · just box down
box *ARGS:
    ./render-box/bin/render-box "$@"

# Not the entry point of deck/ (the Slidev install decks build with: deck/README.md).
# Render a Slidev deck to video from a click list (virtual clock)
deck *ARGS:
    env -u NODE_OPTIONS npx tsx src/deck/render-cli.ts "$@"

# === Prep ===
# Run `just prep` for subcommands

prep *ARGS:
    @./prep/prep-cli.sh "$@"

# === Descript toolkit ===
# Run `just descript` for subcommands

descript *ARGS:
    @./descript/cli.sh "$@"
