#!/usr/bin/env bash
# The corner labels layouts.md lays over each layout (l1.png …): a number and a name (no colons or commas: ffmpeg
# filter syntax), top left, on a transparent 720 × 1280 frame. Drawn by ffmpeg with a system font, so they need nothing
# from outside the repo. Run it here to make them again.
set -euo pipefail
cd "$(dirname "$0")"
FONT="${FONT:-/System/Library/Fonts/Supplemental/Arial Bold.ttf}"

mk() { # mk <file> <number> <name>
  ffmpeg -v error -y -f lavfi -i "color=c=0x00000000:s=720x1280,format=rgba" -frames:v 1 -vf \
    "drawtext=fontfile='${FONT}':text='$2':x=34:y=36:fontsize=22:fontcolor=0x111827:box=1:boxcolor=0xfbbf24:boxborderw=10,\
drawtext=fontfile='${FONT}':text='$3':x=72:y=36:fontsize=22:fontcolor=white:box=1:boxcolor=0x2b303b@0.92:boxborderw=10" \
    "$1"
}

mk l1.png 1 'Home · the camera full frame'
mk l2.png 2 'Stack · captions on the seam'
mk l3.png 3 'A slide with no camera'
mk l4.png 4 'Green-screen corner'
mk l5.png 5 'Head breaks out of the band'
mk l6.png 6 'Behind the head, placed by the face'
mk l7.png 7 'Type · then a freeze'
mk h1.png A 'Before · the frame clips the hair'
mk h2.png B 'After · prep headroom'
