#!/usr/bin/env bash
# auto-edit.sh — Run auto-editor with consistent settings
#
# Usage:
#   ./auto-edit.sh <input.mp4> [output.mp4]
#
# If no output is given, writes to <input>_cut.mp4 in the same directory.

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <input.mp4> [output.mp4]"
  exit 1
fi

INPUT="$1"

if [ ! -f "$INPUT" ]; then
  echo "Error: file not found: $INPUT"
  exit 1
fi

if [ $# -ge 2 ]; then
  OUTPUT="$2"
else
  DIR="$(dirname "$INPUT")"
  BASE="$(basename "$INPUT" .mp4)"
  OUTPUT="${DIR}/${BASE}_cut.mp4"
fi

echo "Input:  $INPUT"
echo "Output: $OUTPUT"
echo ""

# NOTE: --silent-speed causes subtle A/V drift on long recordings.
# auto-editor picks video frames via round(offset * speed) but uses sample-accurate
# atempo for audio — rounding errors accumulate across speed-change boundaries.
# Known upstream issue (github.com/WyattBlue/auto-editor #261, #268, #269), unfixed.
# If lip-sync precision matters, consider --silent-speed 99999 (cut) instead of 2.
auto-editor "$INPUT" \
  --silent-speed 2 \
  --margin 0.25s \
  --video-bitrate 8M \
  --scale 1 \
  --output "$OUTPUT"

echo ""
echo "Done: $OUTPUT"
