#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="$REPO_ROOT/.venv/bin/python3"
# another worktree of Studio (a pinned version in ~/.studio-cache/versions) uses the main checkout's venv (src/lib/python.ts)
if [ ! -x "$PYTHON" ]; then
  main=$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
  [ -n "$main" ] && [ -x "${main%/.git}/.venv/bin/python3" ] && PYTHON="${main%/.git}/.venv/bin/python3"
fi

usage() {
  cat <<'INFO'
Prep CLI - upstream tools for preparing footage before post-production

Silence removal:
  prep auto-edit <input> [output]         Cut silence from raw recording
  prep export-timeline <input> <output>   Export auto-editor timeline as JSON
  prep apply-timeline <tl> <src> <out>    Apply reference timeline to different source
  prep render-timeline <timeline> <output> Render from a converted timeline JSON

Patching:
  prep patch <timeline> <raw> <patch> [-o output] [--cut file]
                                          Splice re-exported segment into cut video

Signal fixes (raw footage, before Descript):
  prep whiten <input> <output> [--keep X.edits.msm] [--range A-B] [--strength 0.9] [--no-grade|--no-whiten] [--debug]
                                          Whiten teeth (preview a --range first)
  prep lut <input> <output> <file.cube> [--intensity 0.5] [--still S]
                                          Apply a colour LUT (Camera Hub's), before whiten

Headroom (a head clipped by the frame top, for cut-out and scaled layouts; docs/headroom.md):
  prep headroom <input> <output> [--top 25%|px] [--keep X.edits.msm] [--range A-B] [--no-blur] [--debug]
                                          The recording on a taller canvas, the clipped cap drawn into the new
                                          rows; OUTPUT.headroom.json records the settings and the fit

Background (remove a mic, stand or clutter from a locked-off shot; docs/background-plates.md):
  prep plate --out <plate.png> <room.mp4:A-B>... [--base S] [--meta k=v]
                                          Person-free plate of the room; a panorama across camera positions
  prep fill <shot> <plate.png> <output> (--poly "x,y x,y ..." | --region x0,y0,x1,y1) [--debug]
                                          Register the shot into the plate, fill; leak-checks every frame

Photos (photo cards; docs/photo-cards.md § Outpainting):
  prep outpaint <image> [--top 25%] [--bottom P] [--sides P] [-n 4] [--out-dir D]
                                          Extend a photo past its edges (Gemini): N candidates, each with its
                                          made pixels' mask (<name>-ext-N.mask.png), and a sheet to pick from
INFO
}

if [[ $# -eq 0 || "$1" == "--help" || "$1" == "-h" ]]; then
  usage
  exit 0
fi

command="$1"
shift || true

case "$command" in
  auto-edit)
    bash "$REPO_ROOT/scripts/auto-edit.sh" "$@"
    ;;
  export-timeline)
    if [[ $# -lt 2 ]]; then echo "Usage: prep export-timeline <input> <output>"; exit 1; fi
    auto-editor "$1" --export json --silent-speed 2 --margin 0.25s --output "$2"
    ;;
  apply-timeline)
    if [[ $# -lt 3 ]]; then echo "Usage: prep apply-timeline <timeline> <source> <output-json>"; exit 1; fi
    $PYTHON "$REPO_ROOT/scripts/apply-timeline.py" "$@"
    ;;
  render-timeline)
    if [[ $# -lt 2 ]]; then echo "Usage: prep render-timeline <timeline> <output>"; exit 1; fi
    auto-editor "$1" --video-bitrate 8M --scale 1 -o "$2"
    ;;
  patch)
    $PYTHON "$REPO_ROOT/scripts/patch.py" "$@"
    ;;
  whiten)
    if [[ $# -lt 2 ]]; then echo "Usage: prep whiten <input> <output> [--keep X.edits.msm] [--range A-B] [--strength 0.9] [--no-grade|--no-whiten] [--debug]  (grade + teeth, one pass)"; exit 1; fi
    $PYTHON "$REPO_ROOT/scripts/grade-whiten.py" "$@"
    ;;
  lut)
    if [[ $# -lt 3 ]]; then echo "Usage: prep lut <input> <output> <file.cube> [--intensity 0.5] [--still S]"; exit 1; fi
    $PYTHON "$REPO_ROOT/scripts/apply-lut.py" "$@"
    ;;
  headroom)
    if [[ $# -lt 2 ]]; then echo "Usage: prep headroom <input> <output> [--top 25%|px] [--keep X.edits.msm] [--range A-B] [--no-blur] [--debug]"; exit 1; fi
    $PYTHON "$REPO_ROOT/scripts/prep-headroom.py" "$@"
    ;;
  plate)
    $PYTHON "$REPO_ROOT/scripts/bg-plate.py" "$@"
    ;;
  outpaint)
    if [[ $# -lt 1 ]]; then echo "Usage: prep outpaint <image> [--top 25%] [--bottom P] [--sides P] [-n 4] [--out-dir D]"; exit 1; fi
    started="$(mktemp)"
    "$REPO_ROOT/scripts/outpaint" "$@"
    # the candidates' sheet is the last thing it writes: without it, nothing was made, whatever the exit
    image="$1"; out_dir="$(cd "$(dirname "$image")" && pwd)"
    for ((i = 1; i <= $#; i++)); do
      if [[ "${!i}" == "--out-dir" ]]; then j=$((i + 1)); out_dir="${!j}"; fi
    done
    stem="$(basename "${image%.*}")"
    made=0; [[ "$out_dir/$stem-ext-sheet.jpg" -nt "$started" ]] && made=1
    rm -f "$started"
    if [[ $made == 0 ]]; then
      echo "prep outpaint made no candidates: $stem-ext-sheet.jpg is not in $out_dir. If uv's environment is" \
        "half made, run it again with: uv run --refresh --script $REPO_ROOT/scripts/outpaint $*" >&2
      exit 1
    fi
    ;;
  fill)
    if [[ $# -lt 3 ]]; then echo "Usage: prep fill <shot> <plate.png> <output> (--poly ... | --region ...) [--debug]"; exit 1; fi
    $PYTHON "$REPO_ROOT/scripts/bg-fill.py" "$@"
    ;;
  *)
    echo "Unknown prep command: $command"
    usage
    exit 1
    ;;
esac
