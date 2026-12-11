# audio

Tools for a finished episode's sound: what happens between the edit's exported WAV and the MP3 that gets published. Each one is a standalone [uv](https://docs.astral.sh/uv/) script. It names its own packages at the top, and uv fetches them the first time it runs, so there is nothing to install but uv (and ffmpeg for `master`).

| Tool | What it does |
|------|--------------|
| `master.py` | An exported WAV → the MP3 to publish: declick, one constant gain to −18 LUFS, a peak limiter, mono 48 kHz MP3, then a check of the MP3. |
| `declick.py` | Removes mouth clicks and other short impulsive clicks from speech. `master.py` runs it first; it also runs by itself. |

## Running them

```bash
studio master episode.wav                    # → episode.mp3 beside it
studio master episode.wav final.mp3 --title "Episode title" --artist "Show name"
studio master episode.wav --dry-run          # declick and measure; print the gain and the encode; write nothing
studio declick in.wav out.wav                # only the declick
studio master --help                         # every option
```

`studio master` and `studio declick` work on files, so they run anywhere, with or without a project. Each script also runs directly (`audio/master.py episode.wav`).

**How a tool here gets its command.** `studio audio` was already taken: it enhances a take's sound inside a video project (`src/commands/audio.ts`). So the tools in this folder are not subcommands of it. Each gets its own verb, `studio <verb>` runs `audio/<verb>.py`, and the arguments pass straight through. To add a tool: put `audio/<verb>.py` here with a uv header and `--help`, add the verb to the `declick | master` list in `bin/studio` with a line in its help, and add a row to the table above. Anything two tools share is imported from the sibling file (`master.py` imports `declick`); there is no package.

## The master recipe

`master.py` does four things, in this order:

1. **Declick** the export into a temporary WAV.
2. **Measure** that WAV's integrated loudness, `I`, with ffmpeg's `ebur128=peak=true`.
3. **Encode** with one gain and a limiter: `volume=<−18 − I>dB,alimiter=limit=0.861:attack=2:release=40:level=disabled`, then `-ac 1 -ar 48000 -c:a libmp3lame -b:a 128k`.
4. **Verify** the MP3 with the same measurement. It should read about −18.4 LUFS with a true peak at or under −1 dBTP. If it does not, the command says what missed and exits 1. The MP3 is kept so it can be listened to.

It keeps two files: the export it was given and the MP3. The declicked WAV is deleted. An existing MP3 is not replaced without `--force`.

Why it is this and nothing more:

- **The gain is constant.** The recipe is for an export whose tracks were each levelled and compressed when they were cleaned up, before the edit. The dynamics are already done, and doing them again would be processing twice. One number moves the whole episode to the target.
- **No `loudnorm`.** On an export that already peaks at 0 dB it falls back to its dynamic mode and rides the gain through the whole episode.
- **Measure after the declick.** Declicking moves peaks by a few tenths of a dB, so the gain is worked out from what will be encoded.
- **The limiter is always on, and only catches peaks.** Each track peaks at −1 dBTP by itself, but where two people talk at once their peaks add: an export can reach 0 dB and clip at one overlap. The limiter's ceiling is −1.3 dBFS (0.861 linear). `level=disabled` stops it turning the level back up afterwards.
- **Judge the MP3, not the WAV.** The MP3 reads about 0.3 LU under the WAV it was made from, so a −18 target lands near −18.4 in the file.

The check passes when the MP3 is within 0.5 LU of the target minus 0.4, and its true peak is at or under −1 dBTP. A miss on the quiet side usually means the limiter was working as a compressor, which is the sign of an export that was not levelled first; this recipe is not the fix for that.

| Option | Default | |
|--------|---------|---|
| `--target` | `-18` | LUFS the gain aims the declicked WAV at |
| `--ceiling` | `-1.3` | the limiter's ceiling, dBFS |
| `--bitrate` | `128k` | MP3 bitrate |
| `--tolerance` | `0.5` | the check: LU either side of target − 0.4 |
| `--max-true-peak` | `-1.0` | the check: the MP3's highest true peak, dBTP |
| `--title`, `--artist` | | ID3 tags. Chapters are not written here |
| `--dry-run` | | declick and measure, print the gain and the encode, write nothing |
| `--force` | | replace the output if it exists |

It also takes every `declick.py` setting (`--band-lo`, `--atten`, …).

An hour of audio takes a few minutes, nearly all of it the declick.

## The declicker

A click is found from the autoregressive prediction residual inside the band where clicks live (800–8000 Hz by default): speech is predictable from its recent past, a click is not. Each one is removed with a smooth bell-shaped gain dip in that band only. The speech under the click and everything outside the band pass through untouched.

Why a band-split dip and not interpolation: a click is a small dot in time and frequency. Interpolating the whole waveform across it destroys the speech formants underneath, which sounds worse than the click. A fast gain notch leaves a new, fainter click. Dipping only the band, smoothly, avoids both.

The defaults were tuned against a commercial declicker's output on one episode and checked on clicks held out from the tuning. `--band-lo` and `--band-hi` are that kind of tool's low and high frequency sliders, and `--atten` is its depth (0 is a full notch, 1 does nothing). The output is a 16-bit WAV at the input's rate and channel count, and the command prints how many repairs it made.

## Tests

```bash
just test-audio          # pytest through uv, about 10 s; `just test` runs it after the unit tests
just test-audio -k gate  # extra arguments go to pytest
```

Without uv the tier is skipped with a line saying so, and the tests that encode skip without ffmpeg. `tests/fixtures/speech.flac` is five seconds of one levelled voice track from a published episode. The tests add synthetic clicks to it and check that the declicker takes them down and touches nothing outside its band, then master it and check the MP3's format, tags, loudness and peak, the exit codes and `--dry-run`.
