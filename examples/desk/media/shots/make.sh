#!/usr/bin/env bash
# The callouts' screenshot (pods.png): a terminal drawn by ffmpeg, so the example needs no real screen. The marks
# find their words in it by OCR at compile. Run it here to make it again.
set -euo pipefail
cd "$(dirname "$0")"
MONO="${MONO:-/System/Library/Fonts/Menlo.ttc}"
vf="drawbox=x=0:y=0:w=iw:h=56:color=0x2a2f3a:t=fill"
for i in 0 1 2; do
  c=(0xff5f57 0xfebc2e 0x28c840)
  vf="${vf},drawbox=x=$((24 + i * 30)):y=19:w=18:h=18:color=${c[$i]}:t=fill"
done
y=100
line() { # line <colour> <text>
  vf="${vf},drawtext=fontfile=${MONO}:text='$2':x=40:y=${y}:fontsize=34:fontcolor=$1"
  y=$((y + 58))
}
line 0x7dd3fc '$ kubectl get pods'
line white@0.55 'NAME                STATUS'
line white@0.92 'coach-agent-7d9f4   Running'
line white@0.92 'coach-web-5c8b2     Running'
line white@0.92 'race-sync-9k2mz     Running'
line white@0.92 'plan-builder-4x7qp  Pending'
ffmpeg -v error -y -f lavfi -i "color=c=0x10161f:s=720x480:d=1" -frames:v 1 -vf "$vf" pods.png
