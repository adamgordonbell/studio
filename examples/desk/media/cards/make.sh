#!/usr/bin/env bash
# The photo card's photo (desk.jpg): one frame of the take, so the example needs no photo of its own. Vision's person
# matte cuts it into layers at compile. Needs media/host.mp4 (dvc pull -R examples/desk). Run it here to make it again.
set -euo pipefail
cd "$(dirname "$0")"
ffmpeg -v error -y -ss 13.9 -i ../host.mp4 -frames:v 1 -vf scale=1280:-2 -q:v 6 desk.jpg
