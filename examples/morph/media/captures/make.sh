#!/usr/bin/env bash
# The three stand-in screen captures the swap and showcase scripts play (screen-a/b/c.mp4): 12 s of terminal-like
# text drawn by ffmpeg, so the example needs no real screen recording. Run it here to make them again.
set -euo pipefail
cd "$(dirname "$0")"
FONT="${FONT:-/System/Library/Fonts/Menlo.ttc}"

mk() { # mk <name> <background> <accent> <line>…
  local name=$1 bg=$2 accent=$3 i=0 vf line t y colour
  shift 3
  vf="drawbox=x=0:y=0:w=iw:h=64:color=black@0.35:t=fill"
  vf="${vf},drawtext=fontfile=${FONT}:text='${name}':x=40:y=20:fontsize=26:fontcolor=white@0.55"
  for line in "$@"; do
    t=$(echo "0.2 + $i * 0.45" | bc -l)
    y=$((130 + i * 78))
    colour=white@0.92
    [ "$i" = 0 ] && colour=$accent
    vf="${vf},drawtext=fontfile=${FONT}:text='${line}':x=70:y=${y}:fontsize=44:fontcolor=${colour}:enable='gte(t,${t})'"
    i=$((i + 1))
  done
  ffmpeg -v error -y -f lavfi -i "color=c=${bg}:s=1920x1080:r=30:d=12" -vf "$vf" \
    -c:v libx264 -pix_fmt yuv420p -crf 20 -movflags +faststart "${name}.mp4"
}

mk screen-a 0x10161f 0x7dd3fc '$ studio compile' 'word timings from head.words.json' 'face positions from head.faces.json' \
  'parsed 5 phrases from the script' 'deck captured' 'lock/showcase.composition.json updated' 'duration 33.1 s'
mk screen-b 0x1a1420 0xf5c542 '$ studio render' 'compiling the script' 'building the proxy, once per recording' \
  'rendering the frames' 'encoding the sound' 'out/showcase.mp4' 'done'
mk screen-c 0x0f1c18 0x7ee0d0 '$ studio cues' '0.0 s   slide full' '1.8 s   slide split' '3.9 s   slide framed' \
  '5.7 s   slide corner' '7.9 s   slide card' '9.6 s   slide corner-again'
