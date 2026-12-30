# WAV export: the app's mix, from the original media

`descript export-wav` (cli/export-wav.ts) renders a composition's master WAV (48 kHz mono s16)
without the app. It mixes the way the desktop/web app's Export → Audio → WAV (normalize off) mixes.
Every mixing rule below was read out of the app bundle (chunk ids below; the bundles and their
deobfuscated excerpts are local extractions under `reference/web-bundles/` and
`reference/deobfuscated/`, gitignored and not in the repo). The media is deliberately not the
app's.

**The app exports from AAC proxies.** Its "lossless" WAV is a mix of 256 kbps AAC-LC transcodes of
the uploads (the MTS audio proxy, below), not of the uploaded files. **We mix the original
uploads.** For the episode this was built on, the uploads are Auphonic-processed 48 kHz s16 WAVs. A port that is exact
to the app would inherit the AAC low-pass (nothing above ~20 kHz), its coding noise, and a bug
in the app's chunked playback. So the rule is: keep the app's real mixing behaviour, drop its
media and its implementation bugs.

| | |
|---|---|
| **Reproduced** (app behaviour) | timeline build: which clips, where, with what gain · a **10 ms linear crossfade centred on every clip-to-clip edit**, both sides playing real media · **5 ms** linear fade-in/out next to a gap or the end · sample placement (ceil/floor of times snapped to 1/1024 frame) · AudioParam ramp arithmetic · **multiplicative** clip × fade, track and mix gain · float32 summing in graph order · length **ceil(duration · 48000)** · float → s16 as ffmpeg does it, **lrintf(x·32768), clipped, no dither** |
| **Deliberately not reproduced** | the AAC proxy media (we read the original upload) · the app's per-fragment playback and its **one-frame chunk slip** (we play each clip as one source) · Chromium's asymmetric int16 → float (v/32767 above zero; we use v/32768, so s16 passes through unchanged) · the app's WAV header (ours names `studio descript export-wav`) |
| **Refused** (not ported) | see "Not ported" — the command stops with a message rather than approximating |

Code: `lib/mixdown.ts` (timeline), `lib/audio/mixdown-render.ts` (engine),
`lib/audio/mixdown-media.ts` (original reader + conversion; proxy decode), `lib/transport/assets.ts`
(original download), `lib/transport/mts.ts` (proxy fetch).

**One thing is added on purpose:** a pause put into the composition (a gap) is digital silence in the app's mix. The
default render puts a quiet moment of the tape beside it under the gap, when the room there is within 55 dB of the
voice (lib/audio/room-fill.ts), and says how many it filled. A stretch where every track is muted at once is filled too. `--silent-gaps` leaves them as the app does, and
`--source app-proxy` always does. Nothing outside the gap and the 5 ms fades beside it changes.

**Music is mixed in.** Layers pinned under the composition play with their trim, gain, fades and volume line (`lib/music-mix.ts`),
summed after the room is put under the pauses. This part is checked against what Music mode plays, not against an export of the app.
A stereo recording is mixed down to the mean of its channels, as an original is.

**A piece to send.** `--range <a>-<b>` takes times or words (`word:so#2-end:done#1`); a word end reaches into the pause beside
it, 0.35 s at most. `--out x.mp3` writes a 160 kbps mp3. The run says when the mix clips.

## Sources (`--source`)

**`original` (default).** For each asset, the artifact with `quality: "original"`
(`GET /projects/{id}/media_assets/{asset}/artifacts`, `downloadMediaArtifact(..., {quality:
"original"})`). That is the file that was uploaded, byte for byte. It is downloaded once to the
audio cache as `<assetGuid>.original.audio`, streamed to disk because a 2 h track is ~0.8 GB.
Then:

- a **48 kHz mono PCM WAV** (s16/s24/s32 or f32, any chunks before `data`) is read in place, with
  random access into its data chunk. Int → float is v / 2^(bits−1). A clip at gain 1 with no fade
  therefore reproduces the upload's s16 samples bit for bit. This is the case verified below.
- **anything else** (another sample rate, stereo, not a PCM WAV) is converted once with ffmpeg
  to `<file>.48k-mono-f32.wav` beside it, and that is read. The run prints what was converted.
  The conversion is pinned in `originalConversionArgs`:
  - downmix: the plain mean of the channels (`pan`, explicit 1/N gains, no renormalisation);
  - resample: swresample's windowed sinc with its default parameters written out
    (`filter_size=32:phase_shift=10:cutoff=0.97`, Kaiser β 9);
  - output: f32, so nothing is dithered or rounded before the mix.

  This path is checked by a unit test (44.1 kHz stereo → 48 kHz mono, level and length). It is
  **not** checked against the app. What the app's server-side proxy transcode does to a 44.1 kHz
  upload is unknown, and with originals that question doesn't matter.

Each clip plays as **one source**: media frames `[M, M+L)` at output frame `S` (`clipPlays`).
Frames before the start of the file or past its end are silence.

**`app-proxy`.** The app's own media and scheduling. It exists as the regression check that the
mixing above is the app's. It reproduces an app export to within the AAC decoder's rounding
(see Verification), and it is cheap to keep: the playlist POST, the fragment cache and the
chunk scheduler. Don't ship its output; it carries the app's slip.

## The path through the app (for reference)

`exportMedia` → `Ei` → `audioExporter` ("BrowserAsyncAudioExporter", a worker) → `dJ`
(chunk-app/58743.js) → `b()`/`yS()`. It renders with the pure-JS audio engine from bundle 4636,
module 86307 (a fork of web-audio-engine: block size 128, float32), and hands the float PCM to
libav.js ffmpeg:

    ffmpeg -f f32le -ar 48000 -ac 1 -i <pcm> -ar 48000 -map_metadata 0 -f wav out.wav

pcm_s16le, so the last step is swresample's `av_clip_int16(lrintf(x · 32768))`: round to nearest
(ties even), clip, **no dither, no resample**. The header is what that ffmpeg writes: `fmt `, then
`LIST/INFO` with `INAM` = composition name, `ISFT` = `Lavf60.3.100`, `ITCH` = `Descript`, then `data`.
(The other WAV path in the bundle, `exportWav`/`nZ`, uses OfflineAudioContext and `round(x·32767)`
via wavefile; the fixture's Lavf LIST chunk shows it is not the one used.)
## Timeline build — reproduced

`n.w` (bundle 9185, module 76936) → `ze`/`he` (chunk-5007/34065.js):

- **Tracks** (`K`): one standard track for loose media on the composition, then one track per
  track scene of every sequence the composition uses, in first-use order.
- **Sequence slicing** (`de`): a composition tau over a sequence becomes the track scene's
  segments under its `[offset, offset + duration]`. Overlap is strict; fully-contained uses the
  1/44100 s fuzzy compare (`o3`); partial segments are clamped (`qE`). A clip cut at its start
  loses its own fade-in, cut at its end loses its fade-out. Clip gain ×= the tau's gain (0 when the
  track scene is muted, or soloed-out). A short tail gets a spacer gap. Offsets are then cumulative.
- **Default fades** (`wb`, bundle 5007 module 48883, `A = 0.005`): every clip edge with no fade set
  gets fade-in −5 ms if the previous segment is a clip else +5 ms, fade-out −5 ms if the next segment
  is a clip else +5 ms. `legacyCrossfades = !isStoryboard`; documents are storyboard, so false.
- **Clip conversion** (`O`, bundle 2565 module 33558). Negative = crossfade: fade-in keyframes
  `(mo − i, 0), (mo + i, 1)` and the clip starts 5 ms early (offset −= e, duration += e,
  mediaOffset −= i, media duration += i); fade-out adds 5 ms at the end and keyframes
  `(mo + h − 2i, 1), (mo + h, 0)`. Net: a **10 ms linear crossfade centred on every clip-to-clip
  edit**, both sides playing real media. Positive fades are 5 ms ramps inside the clip. Keyframes
  become a `volume` GainNode effect.
- A clip whose gain is ≤ 0 is not scheduled at all.
- **A struck composition clip** (`isBlocked`) is stepped over by `he` and by `K`: it takes no time, brings no
  track, and the clips on its two sides are neighbours (a crossfade, not a gap). The live evidence that it takes
  no time is in [coordinate-system.md](coordinate-system.md).
- **Fades set on a composition clip** (`audioFades`). Over a recording they are the clip's own, and `wb` adds the
  default only on a side that has none. Over a sequence (`Z`, `J`, `X`): a fade below zero, a crossfade, is given to the
  track clip whose edge is the composition clip's edge, in place of its 5 ms. A fade above zero becomes a volume curve
  on every track clip it reaches (cropped to the clip by `EA`, 30335.js; none where it is 1 throughout), and the
  clips keep their own edge fades as well: two gains, multiplied. The app never reads the fade's shape here, so all are linear.
  Read from the code of two app builds, the same in both; not yet compared with an app export of such a clip.
## Engine (bundle 4636, module 86307) — reproduced

- Clip placement (`computeStart/EndSampleFrames`, `c$` = round to 1/1024 frame then ceil/floor):
  start frame `ceil(snap(offset·sr))`, media start `ceil(snap(mediaOffset·sr))`, length
  `floor(snap(duration·speed·sr))`.
- Fade AudioParam: `setValueAtTime(first, 0)` then `linearRampToValueAtTime(v, t)` per keyframe;
  event frames `Math.round(t·sr)`; a ramp is a double accumulator `r += grow` stored to float32;
  values are computed per 128-frame block from `floor(S/128)·128`.
- GainNode: gain 1 copies, 0 zeros, else a float32 product. Clips sum into the track, the track is
  scaled by its gain, tracks sum into the mix — all float32, in that order.
- Total length `ceil(duration · 48000)` frames (draft6: 147 536 783, the fixture's length exactly).
## App-proxy media: what the app actually reads

The export does **not** read the uploaded WAV. The clip's data ref is `mts-audio` (bundle 24540):

    POST /v2/mts/{projectId}/asset/{assetGuid}/audio_playlist
      {accept_codecs:["aac","flac"], effects:[], format:"mp4", sample_rate:48000, mode:"export"}

returns `url`, `params` (`codec=aac`, `segment_length=10000000`, signed), `end` and
`fragment_starts` (µs). Fragment i is `${url}?${params}&start=s_i&end=s_{i+1}`: AAC-LC mono 48 kHz
fMP4, 10 s. `LibavExportAudioDecoder` (bundle 5639) decodes each with
`ffmpeg -i seg -map 0:a -ar 48000 out.wav` (s16), and the browser's `decodeAudioData` turns that into
float (Chromium int16→float: v/32767 for v > 0, v/32768 otherwise). Fragment i sits at media frame
`floor(start_i · 48000)`.

So Descript's "lossless" WAV master is a mix of 256 kbps AAC proxies: nothing above ~20 kHz in
the app's file (the AAC low-pass), and a +0.01 dB level difference against the originals.
## The app's late-chunk slip (app-proxy only; not reproduced by default)

A clip does not play as one buffer: `TimelineAudioSource.play` (2565.js class `j`) starts one
`AudioBufferSourceNode` per media chunk (MTS fragment). The export loop (58743.js `b`) renders in
steps of lcm(128, 48000) = 48000 frames (1 s), and after each step calls `scheduleQueuedClips`.
Every clip plays at t = 0, but only chunks inside its prefetch window (`getAudioChunks`: the first
`prefetchSeconds` of its media, none if it starts more than that far ahead) are scheduled; a clip
with more is re-queued and re-played every step. A re-play recomputes the clip from *now*
(`scheduleClip`, 31836.js: media position `l = mediaOffset + (now − offset)`), and the chunk's start is

    chunkWhen = ceil(snap(now·sr)) + floor(snap(chunkStart·sr)) − ceil(snap(l·sr))

instead of the original `ceil(offset·sr) + chunkStart − ceil(mediaOffset·sr)`. When offset and
mediaOffset have different fractional frame parts, the two differ by one: **every chunk scheduled
after its clip has started plays one frame early**, as does its end. The app's export has this; on
draft6 it covers 7 stretches (3:34–3:56, 5:16–5:43, 14:05, 26:34–26:51, 32:02–32:14, 38:48, 44:14–44:20),
and a clip-level renderer is off by a whole sample there (residual −51 dBFS RMS, −7 dBFS peak).

`prefetchSeconds = max(loader.decodeChunkSeconds, 2 s)` (58743.js `yS`). The desktop loader's
default `decodeChunkSeconds` is Infinity (40509.js `oi`), which would schedule everything at t = 0;
the export worker's loader (chunk 6416) is not in the reference. **30 s** predicts exactly those 7
stretches and nothing else (25 s adds 5 more, 32 s drops 2), so the port uses 30
(`EXPORT_PREFETCH_SECONDS`). This is the one constant inferred from output rather than read.

With originals there are no chunks. Every clip is one source, so this slip does not happen and is
not imitated. In those 7 stretches our default render is one frame later than the app's export,
which is the intended position (see Verification).
## Not ported (refused, with a message)

Speed changes (the app time-stretches), clip/track/composition effects (Studio Sound, EQ, a volume
curve, …; a volume that is one level for the whole clip is applied, as gain),
pinned layers with sound that are not music (and, with `--source app-proxy`, all layers), ducking, room tone, a struck clip on a track, `ignoreAlignment` taus,
soloed composition, composition or script gain ≠ 1. Track-scene gain and clip gain are ported
from the code but the fixture only has gain 1. Normalize-on and output rates other than 48 kHz are not ported. (A non-48 kHz *original* is resampled, see Sources.)
## Verification (one full episode draft, 51:13.68)

Reference: the app's own WAV export of the same composition. The project was only read.

### Default (`--source original`), 2026-11-30

`descript export-wav <project> --comp draft6`: 3 assets, all 48 kHz mono s16 WAVs read in place;
7 s to render once the originals are cached. Against the app's export:

| | |
|---|---|
| length | 147 536 783 frames, same as the app |
| correlation | 0.99960 overall; **0.999937** outside the 7 slip stretches |
| level | least-squares gain ours/app 1.0013 (+0.011 dB) |
| residual, whole file | RMS −50.4 dBFS, peak −7.0 dBFS (app RMS −19.4 dBFS) |
| residual outside the slip stretches (97.4 %) | **RMS −58.3 dBFS, peak −22.5 dBFS**, −38.9 dB below the signal |
| inside the 7 slip stretches (3:34–3:55, 5:16–5:41, 14:05, 26:34–26:51, 32:02–32:14, 38:48, 44:14–44:20) | RMS −35.3 dBFS, peak −7.0 at lag 0; with the app shifted one frame: −57.1 dBFS RMS, −18.8 peak. All of it is the app's slip |
| **±20 ms of the 559 edit points** (fade centres, outside slip stretches) | **RMS −63.6 dBFS, peak −35.4 dBFS**, −38.4 dB below the signal |
| elsewhere (outside slip stretches) | RMS −58.3 dBFS, peak −22.5 dBFS, −38.9 dB below the signal |
| > 8 kHz energy in the edit windows, ours / app | +0.10 dB in total |

The residual is the AAC codec, spread evenly over the programme. It is no larger at cuts than
anywhere else (−38.4 vs −38.9 dB relative to the signal; lower in absolute terms because cuts
fall on quieter moments), so the crossfades behave as the app's do and add no harshness. The
stretches where the app is one frame early are the slip, recovered blind: a per-100 ms test of lag
0 against lag 1 finds exactly the 7 stretches the scheduler model predicts.

### App-proxy (`--source app-proxy`), the regression check

`descript export-wav <project> --comp draft6 --source app-proxy` (35 s with the 810 fragments
cached). Re-run 2026-11-30 after the original-media change, unchanged:

| | |
|---|---|
| length | 147 536 783 = 147 536 783 frames; header bytes identical |
| alignment | lag 0 (±1 lag: 209 542 differing samples in a 5 s probe, lag 0: 31) |
| differing samples | 21 662 of 147.5 M (0.015 %), max 2 LSB |
| residual | peak −84.3 dBFS (2 LSB), RMS −128.6 dBFS (app export RMS −19.4) |
| worst 100 ms windows | −114.3 dBFS RMS at 12:33.1, then 15:49.8, 27:46.0, 25:05.5, 29:23.3 (≤ 19 samples each) |
| ±20 ms of the 724 edit points | 33 differing samples in 1.01 M (33 per M), max 1 LSB |
| elsewhere | 21 629 in 146.5 M (148 per M), max 2 LSB |

That residual is not at edits; it is the AAC decode. At near-tie s16 rounding, native ffmpeg's AAC
decoder (9.0.2) differs in the last float bits from the app's libav.js wasm build, so the odd
sample rounds the other way (2 LSB where both tracks do it at once). `-cpuflags 0` (the plain-C
path, as in wasm) removes ~10 % of those; the rest would need libav.js itself.

### Tests

`test/wav-export.test.ts`:

- **app-proxy:** renders 0.4 s around a crossfade and 0.4 s across a late chunk from committed
  decoded proxy media (`test/fixtures/wav-export/`, built by `scripts/wav-export-fixture.ts`).
  It requires the app's samples within 1 LSB. With chunk scheduling turned off, the late-chunk
  case fails.
- **original:** the WAV reader (s16/s24/f32 past a LIST chunk); the 44.1 kHz stereo conversion;
  bit-exact pass-through of one unfaded clip; no slip (a 50 s clip plays media frame M + (n − S)
  throughout, where `app-chunks` slips more than 10 s of it); and a 10 ms crossfade on constant
  media that stays constant to within 1 LSB.
