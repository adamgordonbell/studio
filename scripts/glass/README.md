# Glass: what reached the screen

The preview's own counters said "dropped 0, late 0" while an old picture sat on screen for ~23 frames after every
cut. Glass measures the window from outside instead, through ScreenCaptureKit.

- `build.sh` builds `~/Applications/Glass.app` and signs it with the "Glass Local Signing" certificate, so the
  Screen Recording permission (granted once, to Glass) survives rebuilds.
- `glass <title> <seconds> <out.tsv>` records a window: each delivered frame's display time, the frame number
  `studio-preview --stamp` draws at the window's bottom right, and a luma thumbnail (`<out.tsv>.gray`).
- `report.mjs` turns that into cadence (refreshes per frame), uneven, held, skipped, and, against reference frames
  drawn by `--dump-frames`, **stale** (the picture looks like the previous frame's, not its own) and **unlike**.
- `check <out-dir> <from> <seconds> -- <studio-preview> <args…>` does all of it for a stretch of a project:
  `scripts/glass/check /tmp/g 0 90 -- renderer/target/release/studio-preview --drawlist … --public …`.

`just bench --only preview-screen` runs it on kubecon-type and fails on any stale, unlike or held frame.
