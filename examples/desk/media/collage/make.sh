#!/usr/bin/env bash
# The collage's three pictures (race.png, coach.png, finish.png): flat cards drawn by ffmpeg, so the example needs no
# photos. Run it here to make them again.
set -euo pipefail
cd "$(dirname "$0")"
BOLD="${BOLD:-/System/Library/Fonts/Supplemental/Arial Bold.ttf}"
REG="${REG:-/System/Library/Fonts/Supplemental/Arial.ttf}"

mk() { # mk <name> <background> <ink> <vf…>
  local name=$1 bg=$2
  shift 2
  ffmpeg -v error -y -f lavfi -i "color=c=${bg}:s=720x540:d=1" -frames:v 1 -vf "$1" "${name}.png"
}

# a race bib
mk race 0xf4f1ea "drawbox=x=0:y=0:w=iw:h=110:color=0xd9452b:t=fill,\
drawtext=fontfile='${BOLD}':text='TRAIL RACE':x=(w-tw)/2:y=32:fontsize=52:fontcolor=white,\
drawtext=fontfile='${BOLD}':text='214':x=(w-tw)/2:y=170:fontsize=230:fontcolor=0x1b1b1b,\
drawtext=fontfile='${REG}':text='SEPTEMBER  ·  50 KM':x=(w-tw)/2:y=440:fontsize=40:fontcolor=0x555555,\
drawbox=x=30:y=140:w=24:h=24:color=0x999999:t=fill,drawbox=x=666:y=140:w=24:h=24:color=0x999999:t=fill"

# the coach's plan for the day
mk coach 0x14202e "drawtext=fontfile='${BOLD}':text='AI COACH':x=50:y=50:fontsize=44:fontcolor=0x7dd3fc,\
drawtext=fontfile='${REG}':text='Today':x=50:y=140:fontsize=34:fontcolor=white@0.6,\
drawtext=fontfile='${BOLD}':text='12 km easy':x=50:y=190:fontsize=76:fontcolor=white,\
drawtext=fontfile='${REG}':text='Keep it under 150 bpm':x=50:y=300:fontsize=36:fontcolor=white@0.85,\
drawtext=fontfile='${REG}':text='Race in 23 days':x=50:y=360:fontsize=36:fontcolor=white@0.85,\
drawbox=x=50:y=450:w=620:h=18:color=white@0.15:t=fill,drawbox=x=50:y=450:w=430:h=18:color=0x7dd3fc:t=fill"

# a finish time
mk finish 0x1d1d1f "drawtext=fontfile='${REG}':text='FINISH':x=(w-tw)/2:y=90:fontsize=48:fontcolor=white@0.6,\
drawtext=fontfile='${BOLD}':text='4.43.10':x=(w-tw)/2:y=170:fontsize=150:fontcolor=0xf5c542,\
drawtext=fontfile='${REG}':text='a personal best':x=(w-tw)/2:y=390:fontsize=42:fontcolor=white@0.85"
