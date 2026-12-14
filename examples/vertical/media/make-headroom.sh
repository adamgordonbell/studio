#!/usr/bin/env bash
# The two recordings headroom.md plays, both made from host.mp4 here (nothing extra in DVC):
#   host-clipped.mp4  the take cropped so the frame's top cuts through the hair, as a selfie or a close webcam
#                     does: 1920 × 952, from rows 256-2160 of the 4K frame
#   host-hr.mp4       `prep headroom` of it: 25% more rows on top, the clipped hair drawn in (docs/headroom.md)
# About 10 minutes on an Intel MacBook Pro (Vision on the CPU or the integrated GPU), less on Apple silicon.
# x264, not the hardware HEVC encoder: an Intel Mac's VideoToolbox failed on this size. Run it here; `just bench`
# doesn't need it.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../../.. && pwd)"

if [ ! -f host-clipped.mp4 ]; then
  ffmpeg -v error -stats -y -i host.mp4 -vf "crop=3840:1904:0:256,scale=1920:952:flags=lanczos" \
    -c:v libx264 -crf 16 -preset medium -pix_fmt yuv420p -c:a copy -movflags +faststart host-clipped.mp4
fi
# its transcript: host.mp4's words, stamped with the new file's sha256 (src/sidecars.ts), as `studio audio` does
hash=$(shasum -a 256 host-clipped.mp4 | awk '{print $1}')
old=$(awk -F'"' '/"hash"/ {print $4; exit}' host.words.json)
sed -e "s/$old/$hash/" -e 's/"host.mp4"/"host-clipped.mp4"/' host.words.json >host-clipped.words.json

"$ROOT/scripts/prep-cli.sh" headroom host-clipped.mp4 host-hr.mp4 --x264 "$@"
