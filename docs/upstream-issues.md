# Upstream Tool Issues

Known problems in third-party tools used in the pipeline. Reference for when we build our own replacements.

## auto-editor — A/V sync drift with speed changes

**Tool**: [auto-editor](https://github.com/WyattBlue/auto-editor) (v27.0.0)
**Used in**: `scripts/patch.py` timeline mode only. The silence cut it made (`prep auto-edit`, retired) is done in Descript now (`just descript edit silence`, descript/lib/audio/speed-silence.ts).

### Problem

When using `--silent-speed` (e.g. `--silent-speed 2`), the output video has subtle but measurable audio/video drift. Lips don't match sound, getting worse over time. Noticeable ~30+ minutes into a long recording.

### Root cause

Video and audio use different methods to apply speed changes:

- **Audio**: Sample-accurate time-stretching via ffmpeg `atempo` filter. Precise.
- **Video**: Frame selection by integer rounding: `round((offset + position) * speed)` (`render/video.py:199`). Each speed-change boundary introduces up to ±0.5 frames of error.

The video renderer also discards presentation timestamps (`frame.pts = None`, line 308) and relies on sequential frame counting at constant rate — no self-correction.

Over a long recording with hundreds of silent segments, rounding errors accumulate to visible drift.

### Upstream status

Multiple reports, all closed with partial mitigations:
- [#261](https://github.com/WyattBlue/auto-editor/issues/261) — "The audio and video is not sync"
- [#268](https://github.com/WyattBlue/auto-editor/issues/268) — "Audio out of sync on HD videos"
- [#269](https://github.com/WyattBlue/auto-editor/issues/269) — Most detailed. Traces to PTS handling change. Maintainer's `int()` → `round()` fix and `--no-seek` shipped here.
- [#98](https://github.com/WyattBlue/auto-editor/issues/98) — "Audio/video desync"
- [#255](https://github.com/WyattBlue/auto-editor/issues/255) — "Hope to adjust the sync offset"
- [#193](https://github.com/WyattBlue/auto-editor/issues/193) — "Offset to Sync Video and Audio?"

Mitigations shipped:
1. `int()` → `round()` on frame index — reduced drift (already in v27.0.0)
2. `--no-seek` flag — fixes a *separate* seek-related drift (keyframe landing inaccuracy), not the speed-rounding drift

The speed-rounding drift remains unaddressed.

### Workarounds

- **Cut instead of speed**: Use `--silent-speed 99999` (effectively cuts silence) instead of `--silent-speed 2`. No speed changes = no drift.
- **Post-hoc sync**: Re-encode output through ffmpeg with `-async 1` to force A/V sync correction.
- **Export EDL**: Use `--export premiere` or `--export resolve` and let a proper NLE handle speed changes.

### If we build our own

Key design requirements to avoid this:
1. Use proper PTS on output video frames — don't rely on frame counting
2. Apply speed changes to audio and video using the same time model (not atempo for one and frame-index rounding for the other)
3. Or: operate at the container/edit-list level (like an EDL) rather than re-encoding, letting the playback engine handle speed
