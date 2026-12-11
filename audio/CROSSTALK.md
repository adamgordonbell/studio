# Crosstalk gate

Two people, two mics, one room: each mic records its own speaker and, 20 to 30 dB down, the other one. `studio crosstalk-gate` mutes that bleed, so each track holds only its own speaker and is silent while the other talks. It runs on the raw mics, before any speech enhancement or levelling.

Both tools here are uv scripts that name their own packages, so there is nothing to install but uv. `studio crosstalk-gate` runs `audio/crosstalk_gate.py` and `studio normalize-pair` runs `audio/normalize_pair.py`, from any directory; the files also run directly. The other audio tools are in [README.md](README.md).

```bash
studio crosstalk-gate --a host.wav --b guest.wav --a-label host --b-label guest --out-dir cleaned/
# -> cleaned/host_cleaned.wav, cleaned/guest_cleaned.wav
```

A two-hour recording takes about six minutes on eight workers. The run prints the measured mic balance and the share of each track it kept, which should be close to each speaker's share of the talking.

## What comes out

- `<label>_cleaned.wav` per speaker in `--out-dir`, or the two paths given as `--a-out` and `--b-out`. The labels default to `a` and `b`.
- 16-bit PCM mono at the input's sample rate, starting at the same sample as the input and as long as it (to the 10 ms frame), so the pair stays in sync with each other and with the raw mics.
- Kept speech is the input's own samples. Muted stretches are digital silence, with a 25 ms fade at each edge.

Each file becomes one speaker's track in the Descript project, and Descript names the track after the file (`host_cleaned`). The Descript toolkit works on what the gate leaves: `edit spread-crosstalk` moves apart the places where both really talk at once, which the gate keeps on both tracks, and `edit redact-bleeds` silences leftover bleed where it shows up at a cut ([descript/docs/crosstalk-turns.md](../descript/docs/crosstalk-turns.md)).

## Detect on one pair, render another

The detector wants the two mics as recorded. What you want muted and written may be a different copy of a track, say one with its level brought up. Pass that as `--a-render` or `--b-render`:

```bash
studio crosstalk-gate --a host.wav --b guest.wav --b-render guest-levelled.wav --out-dir cleaned/
```

Detection then reads `--a`/`--b`; the loudness comparison that decides each section, and the output, use the render pair. All the files must share one sample rate and timeline.

## The mic balance

Everything here compares the level on one mic with the level on the other, so it needs the point at which neither speaker is the louder one. That depends on the mics, their gain and where people sit. With `--balance auto` (the default) it is measured from the audio: the level difference sits in two clusters, one while only A talks and one while only B talks, and the balance point is halfway between their medians. It is measured once for the detect pair and once for the render pair, and printed. A warning appears when the estimate made before detection and the re-measure from the detector's own labels differ by more than 3 dB.

Each speaker's own track then gets `--keep-lean-db` (5 dB) in their favour. A plain midpoint mutes short quiet replies; the price of the lean is a little bleed, not lost words.

`--balance fixed` uses a constant 5 dB instead, with no lean.

## normalize-pair

```bash
studio normalize-pair --in-a host.wav --in-b guest.wav \
    --out-a host.norm.wav --out-b guest.norm.wav --label-a host --label-b guest
```

Brings each track's speech to the same level (the median of its active 10 ms frames to -20 dB) and writes a manifest of the gains. It exists because a gate with fixed thresholds only carries from one recording to the next when the input level is consistent, and one mic in a pair can be recorded 15 dB quieter than the other.

Two things to know before using it:

- **Its outputs are detector input only.** They are float WAVs whose peaks can pass full scale. Rendered to 16-bit they clip. Use them as `--a`/`--b` and give the gate the original mics as `--a-render`/`--b-render`; the gate warns when a render track would clip.
- **It may not be needed.** It raises each track's bleed by the same gain as its speech, so it moves the balance between the mics by the difference of the two gains. With a fixed balance point that shift is an error. The measured balance should make the gate indifferent to it, and the raw pair is the simpler input. The measured balance has been checked by ear on a raw pair only, not yet on a normalized one.

## How it decides

1. **Detect.** In 30 s chunks, every 10 ms frame is labelled A, B, both or neither ([crosstalk_detector.py](crosstalk_detector.py)). A filter fitted on the stretches where one speaker is alone predicts the bleed on the other mic; what is left after subtracting it is that mic's own sound. A quiet mic counts as a real voice when that remainder stands well above its noise floor and its envelope is not just following the loud mic.
2. **Smooth.** Pauses under 120 ms inside a run are closed unless the partner is talking in them, and runs under 150 ms are dropped.
3. **Gate.** Each mic's energy is cut into utterance-sized sections: frames above a floor (22 dB under the mic's speech peak) where this mic is not partner-dominated. A whole section is kept when the detector labels at least 35% of it as this speaker, or when it is clearly the louder mic (median 6 dB or more), which rescues short bursts the detector's 500 ms window misses. Bleed is partner-dominant, so it never forms a section, and a partner-dominant gap of 150 ms or more is a real turn and is never bridged.
4. **Tail release and edge pad.** A sentence's trail-off falls below the section floor, so a section is held open through its decay while this speaker is outright the louder one. Soft onsets and final consonants are quieter still, so each kept section is extended 175 ms back and 125 ms forward, stopping at the first frame where the partner is speaking.

The flags (`--section-drop-db`, `--dom-margin-db`, `--dom-keep-db`, `--section-gap-ms`, `--partner-turn-ms`, `--weight`, `--release-*`, `--pad-*-ms`) are rarely needed. To try settings without detecting again, save the state track once and gate from it:

```bash
studio crosstalk-gate --a host.wav --b guest.wav --out-dir try1/ --save-states states.npy
studio crosstalk-gate --a host.wav --b guest.wav --out-dir try2/ --load-states states.npy --pad-pre-ms 0
```

The state track is a NumPy `uint8` array, one value per 10 ms: 0 neither, 1 A, 2 B, 3 both.

## Limits

- Two mics, one room, a bleed path that stays put. Moving a mic mid-recording changes the filter the detector fits; each 30 s chunk is fitted separately, so it recovers, but the chunk with the move in it is unreliable.
- A reply much quieter than the partner's bleed on the same mic can be muted. Listen to the places where one speaker's kept share looks low.
- The defaults were tuned by ear on a handful of episodes of one show, recorded on one pair of mics.

## Test

`tests/crosstalk-gate.test.ts` (in `just test`; skipped where uv is not installed) runs both tools on `fixtures/crosstalk/mic-a.flac` and `mic-b.flac`: 24 s of a published CoRecursive episode, resampled to 16 kHz to keep it small, in which A holds the floor for the first half and B for the second. It checks that each cleaned track is silent where the other speaker talks and identical to its input where its own speaker does.
