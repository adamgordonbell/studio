#!/usr/bin/env bash
# The caption badge (k8s.png): a small round mark drawn by ffmpeg, standing in for a logo. Run it here to make it again.
set -euo pipefail
cd "$(dirname "$0")"
BOLD="${BOLD:-/System/Library/Fonts/Supplemental/Arial Bold.ttf}"
ffmpeg -v error -y -f lavfi -i "color=c=black@0:s=160x160:d=1,format=rgba" -frames:v 1 -vf \
  "geq=r='50':g='110':b='230':a='if(lte(hypot(X-80,Y-80),76),255,0)',drawtext=fontfile='${BOLD}':text='K8S':x=(w-tw)/2:y=(h-th)/2:fontsize=48:fontcolor=white" \
  k8s.png
