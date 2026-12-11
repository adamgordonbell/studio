# The spectrogram lane

`g` cycles a spectrogram through the source lanes (off → lane 0 → lane 1 → … → off).
It shows what a waveform can't: *where in the spectrum* a click, a dropout, or a bad
edit seam sits. A click is a full-height vertical line across every band; a bad seam is
a hard vertical edge where broadband energy stops mid-syllable.

This is a new **tile kind** in the existing tiling system, not a new view. It reuses the
fixed-grid tile cache, the zoom buckets, the bounded fetch scheduler, and the
source-clock invalidation rules in `client/peaks.ts` unchanged.

## Why cells, not an image

The wire format is one **byte per (time, band) cell** — quantised dB — from `/spectro`,
not JSON and not a PNG.

- **JSON is out.** A tile is `timeBins x bands` values, ~128x a peak tile's payload.
- **PNG** costs a decode plus a resident ~2 MB RGBA bitmap per tile.
- **A flat `Uint8Array`** is ~128 KB for a 1024x128 tile. A 2048-bin peak tile is 2048
  two-element JS arrays, which is the same ballpark of heap once parsed — so spectro
  tiles ride the existing weighted LRU at the **blend weight**, not as a special heavy
  class needing its own eviction story.

The decisive win: **cells are dB, so the colour map lives on the client.** Palette, dB
floor and contrast are all repaintable straight from cache with zero refetch — the one
thing a baked image can never give you.

Measured on a full-length episode track: 1.3–8 ms per tile off the cached 16 kHz
PCM, 16–256 KB raw, ~5.5x gzip on real tape. That speed is why tiles compute per request
instead of being pre-rendered — an ffmpeg spawn per tile is ~650 ms.

## Constraints worth knowing

- **8 kHz ceiling.** Windows come off the same 16 kHz PCM cache `/peaks` uses
  (`PEAKS_CACHE_SR`), so the axis stops at Nyquist. Fine for click-hunting — clicks are
  broadband and show up low — but the top octave isn't there. Decoding spectro at its
  own rate is the fix if that ever matters.
- **One lane at a time**, by construction: `PB.spectroLane` is a single index. That
  bounds the cache and is what earns the lane enough vertical pixels to read a frequency
  axis at all.
- **Lanes grow (150 → 260 css px) when it's on, and ALL lanes grow.** Uniform lane
  height is load-bearing: `SRB + i*bandH` is assumed by the paint sites *and* by
  `srcLaneFromY`/`srcEdgeInfo`, which map a cursor y back to a lane. Per-lane heights
  would mean rewriting the redact drag hit-testing.
- **Band count rides in the tile key's `mode` field**, so resizing a lane mints new keys
  rather than mixing row counts inside one cached tile.

## Two traps, both hit during the build

**Log bands may share an FFT bin — do not force them apart.** At 16 kHz with a 512-point
FFT the bins are 31 Hz apart, so every log band below ~600 Hz wants the same bin. Widening
each band until it was unique (the obvious-looking fix) silently turned the bottom of the
axis linear and shifted every band above it, putting a 1 kHz tone in the wrong row. Letting
bands repeat a bin is what a log-scaled image does anyway.

**A third, found later, and the one that actually made it look bad.** The FFT size was
derived from the hop (`nextPow2(hop * 2)`). At a tight zoom the hop is ~2 ms, so W came out
**256** — 62.5 Hz bins at the 16 kHz cache rate. Combined with the log axis above, that put
everything under ~600 Hz in the first ten bins: measured on a 120 Hz harmonic stack, the
bottom half of the axis carried **nine distinct values across 64 rows**. It read as wide
horizontal plateaus, which look like a rendering bug and are in fact an absence of data.
Time resolution was never the scarce quantity here; frequency was. The FFT now FLOORS at
1024 (15.6 Hz bins, a 64 ms window) and the hop only pushes it up, so successive columns
overlap heavily — which is what an STFT is for, and what the factor of 2 was avoiding.
Nine distinct values becomes twenty-one, for 13 ms/tile against 4.6. Going on to 2048 buys
nothing measurable and costs double.

**Palette applies to a WINDOWED byte, not the raw byte.** Cells span the full capture range
(-78..-8 dBFS) and speech only occupies the middle, so mapping that range straight onto a
colour map leaves the loud parts short of the top and spends the bottom third colouring
air. Both views re-window between a black point and a white point first (defaults 48/215,
about -65 and -19 dB) and use inferno rather than cividis, which spends real colour across
the range that carries information. Inferno stays safe for red-green colour blindness: it
is strictly monotonic in lightness, so ordering is carried by brightness and hue is only a
bonus cue. The chain view exposes both points as live dials; the editor lane hard-codes the
defaults, since the lane there is a check-this-edit view rather than an inspection surface.

**Band energy is a SUM, not a mean.** Mean-power-per-bin reads ~50 dB low and floors every
cell to 0. The normalisation is Parseval with the Hann window's power gain
(`0.1875 * W^2 * r^2`), so a full-scale sine reads -3 dBFS.

## On the chain view (`/chain/<episode>`)

The same tile kind, on the stacked per-stage player — press `g`. Stage comparison is
where a spectrogram earns its keep: a gate's effect on the noise floor, an enhancer
inventing a top octave, a seam that stops broadband energy mid-syllable all read as
roughly the same *envelope*, and as obviously different spectra.

It rides the **solo**, not a separate selection: `g` toggles it on whichever lane you are
hearing, and `↑`/`↓` step the solo through the stack — so the gesture is hold an instant,
walk the stages, watch the spectrum change. The soloed lane grows to 360px while it is on
(the stack's own height, `[`/`]`, now goes up to 520px) because a spectrogram in a 96px
lane is a smear. Per-lane heights are fine here — each canvas carries its own — unlike the
editor's source lanes, where uniform height is load-bearing for the drag hit-testing.

**It costs no extra disk.** `/chain/<ep>/spectro` reads the same 16 kHz PCM cache the
waveform already decoded for that lane, so it adds compute per request and nothing at
rest. That matters here more than in the editor: a full nine-lane episode is ~5 GB of
cache, which is why the cold decode is queued two at a time. A lane still decoding
answers with an empty body — the client keeps the waveform up and retries rather than
caching a black tile.

Measured on a full-length episode track at 1000s, 8s window, 256x128 cells, one tile per stage: the reduction
is visible in the numbers before you even look at it — `gate` leaves 51.8% of cells above
the floor, `enhance` 31.8% (mean cell 43.0 vs 18.6). That is Adobe removing spectral
content, which is exactly the thing the waveform cannot show you.
