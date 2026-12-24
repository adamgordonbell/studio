# audio

Tools for an episode's sound at the two ends of the edit. Before it: the crosstalk gate, for two people recorded on two mics in one room. After it: the master, which takes the edit's exported WAV to the MP3 that gets published. Each one is a standalone [uv](https://docs.astral.sh/uv/) script. It names its own packages at the top, and uv fetches them the first time it runs, so there is nothing to install but uv (and ffmpeg for `master`).

Speech clean-up of a single track (denoise, levelling) is not here: that is `src/tools/helpers/auphonic-enhance`, which `studio audio` runs on a take ([scripts/README.md](../scripts/README.md)).

| Command | File | When | What it does |
|---------|------|------|--------------|
| `studio crosstalk-gate` | `crosstalk_gate.py` | raw mics, before clean-up and the edit | Two mics in one room → one track per speaker with the other speaker's bleed muted. Details in [CROSSTALK.md](CROSSTALK.md). |
| `studio normalize-pair` | `normalize_pair.py` | before the gate, rarely | Brings both mics' speech to one level, as input for the gate's detector only. |
| `studio master` | `master.py` | the edit's exported WAV | → the MP3 to publish: declick, one constant gain to −18 LUFS, a peak limiter, mono 48 kHz MP3, then a check of the MP3. |
| `studio declick` | `declick.py` | by itself, when needed | Removes mouth clicks and other short impulsive clicks from speech. `master` runs it first. |

`crosstalk_detector.py` is the gate's detector, imported by it and not a command.

## Running them

```bash
studio crosstalk-gate --a host.wav --b guest.wav --a-label host --b-label guest --out-dir cleaned/
                                             # → cleaned/host_cleaned.wav, cleaned/guest_cleaned.wav
studio master episode.wav                    # → episode.mp3 beside it
studio master episode.wav final.mp3 --title "Episode title" --artist "Show name"
studio master episode.wav --dry-run          # declick and measure; print the gain and the encode; write nothing
studio declick in.wav out.wav                # only the declick
studio master --help                         # every option
```

All four work on files, so they run anywhere, with or without a project, and relative paths are read from where the command was typed. Each script also runs directly (`audio/master.py episode.wav`), and each takes `--help`.

**How a tool here gets its command.** `studio audio` was already taken: it enhances a take's sound inside a video project (`src/commands/audio.ts`). So the tools in this folder are not subcommands of it. Each gets its own verb, `studio <verb>` runs `audio/<verb>.py` (a hyphen in the verb is an underscore in the file name), and the arguments pass straight through. To add a tool: put `audio/<verb>.py` here with a uv header and `--help`, add the verb to the `declick | master | …` list in `bin/studio` with a line in its help, and add a row to the table above. Anything two tools share is imported from the sibling file (`master.py` imports `declick`); there is no package.

## The crosstalk gate

Each mic in a shared room records its own speaker and, 20 to 30 dB down, the other one. `studio crosstalk-gate` mutes that bleed: each output is the input's own samples where its speaker talks and digital silence where the other does, 16-bit mono at the input's rate, in sync with the raw mics. It runs on the raw pair, before any speech clean-up or levelling, and a two-hour recording takes about six minutes.

It writes `<label>_cleaned.wav` per speaker into `--out-dir` (or to `--a-out` and `--b-out`), prints the mic balance it measured and the share of each track it kept. [CROSSTALK.md](CROSSTALK.md) has the rest: detecting on one pair and rendering another, the mic balance, when `normalize-pair` is and is not needed, how a section is kept or muted, the tuning flags and the limits.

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

This tier covers `declick` and `master`. Without uv it is skipped with a line saying so, and the tests that encode skip without ffmpeg. `tests/fixtures/speech.flac` is five seconds of one levelled voice track from a published episode. The tests add synthetic clicks to it and check that the declicker takes them down and touches nothing outside its band, then master it and check the MP3's format, tags, loudness and peak, the exit codes and `--dry-run`.

The crosstalk gate's test is `tests/crosstalk-gate.test.ts` at the repository root, in the unit tier (`just test`). It runs the gate and `normalize-pair` on `fixtures/crosstalk/`, 24 s of two mics from a published episode, both through the scripts and through `studio crosstalk-gate`.
