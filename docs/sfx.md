# Sound effects cued by graphics

The creators surveyed for the effects catalog put a whoosh, pop, click or hit under almost every graphic entrance, mixed under the voice. Studio can do the same. With `sfx: auto` in `studio.yaml`, each graphic event the planner places gets a default sound, timed against what the picture does. Words on screen are the exception: a `type` block, a title, a name card, a lower third, a stat and the like are silent, the way subtitles are, unless their own cue asks for a sound. Every sound is mixed into one sound-effect bus under the voice. It is off unless a project or a cue turns it on.

```yaml
# studio.yaml
sfx: auto # every graphic event gets its default sound (absent or `off`: none)
sfx-level: -12 # optional: each sound's level against the voice, in dB (the default)
```

```
**Every September I race** my friend Malcolm.
> [1]: type "EVERY SEPTEMBER / I RACE" style=front            # silent: text coming in makes no sound by default
> [1]: type "EVERY SEPTEMBER / I RACE" style=front sfx=auto   # whoosh, pop, tick: the type defaults
> [1]: type "EVERY SEPTEMBER / I RACE" style=front sfx=ding   # one ding on its first word
> [1]: sfx riser                                              # a one-off sound, ending on the word
```

## The defaults

| Graphic event                                                                        | Sound                                                        | Timing                                                                                  |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `type` block with `sfx=auto`, its first word (none without it)                       | `whoosh-short`                                               | peaks 60 ms into the word's entrance, so it starts about 3 frames before the word shows |
| `type` with `sfx=auto`, a big (hero) line                                            | `pop` on its first word                                      | the pop's transient lands 1 frame before the word shows                                 |
| `type` with `sfx=auto`, a later small line                                           | a tick on its first word (`tick-1..3` in turn, 5 dB quieter) | as the pop                                                                              |
| punch-in: a cut to a tighter camera (`camera static zoom=`), a `jump`                | `hit`                                                        | 1 frame before the cut                                                                  |
| a switch between recordings that is not a cut                                        | `swipe`                                                      | peaks on the switch's midpoint                                                          |
| `shot`, `img`, `overlay`, `stack`, `sequence`, `compare`, `photo-card`, `screenshot` | `whoosh`                                                     | peaks 120 ms into the entrance                                                          |
| `chart`, `graphic`, `gauge-run`, `speedometer`, a graphic the table does not name    | `whoosh-short`                                               | as above                                                                                |
| `badge`, `logo`, `confetti`, `collage`                                               | `pop`; a picture-in-picture gets `pop-low`                   | on the entrance                                                                         |
| `mark`                                                                               | `click`                                                      | on the entrance                                                                         |
| deck: a `slide` change                                                               | `whoosh`                                                     | peaks 120 ms after the cue fires                                                        |
| deck: a `click` or `step` with `sfx=auto` (none without it)                          | `click`                                                      | on the cue                                                                              |

Words on screen make no sound unless their own cue says `sfx=auto` or `sfx=<name>`, even with `sfx: auto` in `studio.yaml`. They are silent the way subtitles are. That covers a `type` block and the cards that are mostly words: `title`, `title-card`, `title-style`, `name-card`, `lower-third`, `info-card`, `list-panel`, `list-section-intro`, `definition-run`, `stat` and `tag`. With `sfx=auto` each one gets its kind's sound: a short whoosh, a whoosh for `list-section-intro`, a pop for `tag`. A deck `click` or `step` is silent too, since it mostly reveals a line of text and the cue cannot say whether it does. A slide change still whooshes. A `chart` keeps its short whoosh: it is a graphic arriving, not words. A cut back to a wider camera, a slow zoom, captions and the type's exit make no sound either. The table is `src/sfx/cues.ts`, by kind. A graphic the table does not name gets the short whoosh. A block's own `sfx=<name>` plays on any component.

## Overrides

- **Per cue: `sfx=auto|off|<name>`** works on any verb, like `behind=`. `off` silences that block. A library name replaces the block's defaults with that one sound on its entrance. `auto` gives the block its defaults when the project has `sfx:` off. On words on screen (a `type` block, a title, a lower third, …) and on a deck `click` or `step`, it is the only way to get them. On a camera cue (`> [3]: camera static zoom=1.2 sfx=swipe`) it sets the punch-in's sound. On a deck cue (`> [2]: slide intro sfx=off`) it sets the slide change's sound.
- **One-off sounds: `> [n]: sfx <name>`.** This plays a sound at the anchor's word, `pad=` and `vol=` as on any cue. A name that is not a file of the project's but is a library sound goes on the bus: its hit lands on the word (1 frame early), so a `riser` builds up to the word and ends on it. A project file (`sfx cha-ching` for `media/cha-ching.mp3`) plays as before, at `vol=`, outside the bus.
- **A slide's frontmatter `sfx:`** (msm-spec.md § Slide decks) still plays its own files. A default never lands within 150 ms of one of those, or of any project-file `sfx`.

## The library

`sfx/library/` has 13 sounds: `whoosh-short` (0.28 s), `whoosh` (0.5 s), `whoosh-long` (0.9 s), `swipe`, `pop`, `pop-low`, `click`, `tick-1`, `tick-2`, `tick-3`, `riser` (1.2 s), `hit` and `ding`. All are 48 kHz mono 16-bit WAV, 548 KB in all.

`sfx/generate.py` (a uv script) makes them all from noise and sine waves with fixed seeds. A whoosh is noise through a band-pass sweeping up and back. A pop is a sine falling fast in pitch. A hit is a kick-like falling sine, slightly saturated. The ding uses a struck bar's inharmonic partials. No recording or third-party sample is involved, so there is no licence to track. Each sound is normalised to the same loudest 100 ms (-12 LUFS, K-weighted) with its peak under -1 dBFS. `sfx/library.json` records each one's length and `peakMs`, the moment it is heard, which is what a cue lines up. To change a sound, edit its function, run `sfx/generate.py`, and commit the script, the WAVs and the JSON together.

## The mix

Compile (`applySfx` in `src/sfx/index.ts`, after the plan) collects the cues, places them and mixes them into `out/sfx/sfx-<hash>.wav`. That is one mono file the length of the video, added as one audio entry on its own `sfx` layer. It is remade only when a cue, the level, the voice or the library changes. Both renderers, `--range`/`--changed` and both previews play it like any other sound. The native preview mixes the composition's audio entries with the export's own filter graph (`renderer/src/bin/studio-preview/audio.rs`), and Remotion's `AudioEntry` plays the file. So the preview has the effects too.

- **Level.** Each sound plays so that its loudness, spread over a 3 s short-term window, is `sfx-level` dB (default -12, the surveyed creators' level) under the voice's integrated loudness. The voice is measured from the composition's first sound with ffmpeg's ebur128 once per file and kept in `out/sfx/voice-loudness.json`. With no voice, -16 is assumed. Every library sound is levelled this way by its own short-term loudness (`cueGainDb` in `src/sfx/mix.ts`), so a loud sample and a quiet one land at the same level. Ticks sit 5 dB lower, clicks 3 dB and `whoosh-long` 2 dB. Nothing ducks the voice. The effects are short and sit under it, so the voice keeps its level and the sounds never cover a word.
- **Speech comes first.** Each sound's loudest 100 ms is held at least 9 dB under the loudest 100 ms of speech within 300 ms of it. A sound that would be louder is turned down, never up. The voice is never ducked: the effect gives way. The voice is read from a mono copy in `out/sfx/`, made once per voice file.
- **Spacing.** No two sounds are heard within 150 ms of each other, measured between the moments they hit. A whoosh or swipe gets 250 ms, so a hit does not land inside its noise. At most 4 defaults play in any 5 s, the reference videos' density near graphics. An explicit cue always stays and counts toward the 4. Between two defaults the more prominent one stays (a hit, then a pop, then a whoosh, then a click, then a tick), and on a tie the earlier one. The compile line counts what was left out.
- **Variation.** Each hit is played up to ±1 semitone off pitch (varispeed, so a little longer or shorter) and up to ±1.5 dB off level. The amounts are seeded from the sound and its time, so a recompile sounds the same, and two pops a second apart do not.
- **Ceiling.** The bus is soft-limited at -1 dBFS. Compile warns if that takes more than 1 dB off anything.

Compile prints one line, for example `sfx: 10 sounds (10 from graphics, 0 cued), 1 left out (too close to another, or too many in 5 s), 2 turned down to clear the speech; 12 dB under the voice (-14.2 LUFS)`. It writes `out/sfx/cues.json`: each sound's hit time, start, cause, playback rate, gain and any speech clearance, plus what was left out.

### Measuring it

```bash
sfx/measure.py <out>/sfx/cues.json [--mix out/<script>.mp4] [--json report.json]
```

This prints the voice's and the bus's integrated loudness, and for each cue the bus's 3 s short-term loudness against the voice, its loudest 100 ms against the voice's loudest 100 ms nearby, and the density (closest pair, most hits in 2 s and 5 s). With `--mix` it also prints what the effects add to the render's loudness.

The worked example is `examples/kubecon-promo/kubecon-sfx.md`. It is `kubecon-type.md` with `sfx=auto` on its punch-in, while the project leaves `sfx:` off, so the example's other scripts stay silent. Its four `type style=front` blocks carry no `sfx=`, so they are silent. Render it with `just motion render kubecon-promo` and `STUDIO_SCRIPT=kubecon-sfx` (or `studio render kubecon-sfx` inside the project). `sfx: auto` in `studio.yaml` would give every script the same defaults.

On that script (33 s; voice -14.2 LUFS), the default level gives one sound: the punch-in's `hit` at 30.1 s, turned down 7.3 dB to clear the speech round it. Near speech, the 9 dB clearance decides the level more than `sfx-level` does. On an earlier version of this script with the type blocks sounding, -16 and -12 came out nearly the same. Every one of its sounds was turned down 3–11.5 dB at -12.

### Each library sound, levelled

Each library sound was mixed through `mixBus` at the default level, one every 4 s, with no speech to clear, at its own pitch and level. Its loudness was then read back from the bus.

| Sound                                               | Trim | 3 s short-term | Loudest 400 ms | Loudest 100 ms |
| --------------------------------------------------- | ---- | -------------- | -------------- | -------------- |
| `whoosh-short`, `whoosh`, `swipe`, `pop`, `pop-low` | 0    | -12.0          | -3.2           | +2.4 to +2.8   |
| `hit`                                               | 0    | -12.0          | -3.3           | +1.2           |
| `riser`                                             | 0    | -12.0          | -3.4           | +0.3           |
| `ding`                                              | 0    | -12.0          | -4.2           | -1.8           |
| `whoosh-long`                                       | -2   | -14.0          | -5.3           | -0.4           |
| `tick-1..3`                                         | -5   | -17.0          | -8.2           | -2.2           |
| `click`                                             | -3   | -15.0          | -6.2           | -0.2           |

All figures are dB against a voice at -30 LUFS, low enough that nothing reaches the bus's ceiling. Every sound lands on its target short-term level to 0.1 dB. The loudest 400 ms agree within 1 dB, apart from the trims. The longer sounds (`hit`, `riser`, `ding`) spread the same energy over more time, so their loudest 100 ms is lower. They are held at a sustained level, which is how they are heard.

Against a real voice (-14.2 LUFS) and away from speech, most sounds still land on target. `whoosh-short`, `pop` and `pop-low` lose up to 2.5 dB of sample peak to the -1 dBFS soft limiter, but their loudness does not change. Ticks come out 0.5 dB under. `click` is the outlier. Its peak sits 24 dB over its loudest 100 ms, against about 12 dB for the others (`sfx/generate.py` could not bring it to -12 LUFS under -1 dBFS; it is -25.4). At -12 its matched gain would put the peak at +10 dBFS. The limiter takes about 11 dB off that peak, and the click lands 4 dB quieter than its target, under a tick. No trim fixes that: raising the trim 6 dB gains under 2 dB of loudness, all of it limited. The fix is a click with less of a spike, in `generate.py`. Until then a click (a `mark`, or a deck `click` or `step` with `sfx=auto`) plays somewhat quieter than the rest. Where one plays, compile will usually warn that the bus was limited.

A blind review of the numbers from the first pass found three things. One block ran 8 sounds in 5 s, twice the reference. A whoosh sat 173 ms in front of a pop. Two cues were within 6 dB of the speech. Those became the density cap, the 250 ms whoosh gap and the speech clearance.

### Against the reference videos

Sixteen hits were measured at graphic onsets in the catalog's reference clips (Fireship, NetworkChuck, DOAC shorts, Mrwhosetheboss, Veritasium, Matt D'Avella). A hit's level is estimated as the power above the speech just before it, so the numbers are approximate. Hits ran 10–270 ms (median 113). Their loudest 100 ms sat a median 3.6 dB _over_ the voice's integrated loudness, about -11 dB in 3 s short-term terms. The default, `sfx-level: -12`, puts the library's sounds at that level: their loudest 100 ms sits 2.4–2.8 dB over the voice's integrated loudness (above). The first default, -20, was 8–10 dB quieter than those creators. Timing against the picture was too noisy to read from mixed audio. The 1-frame lead is the editor's habit the catalog gives.

## Not done

- **Typewriter ticks per letter.** `type` reveals word by word (or line by line), so the ticks are per word or line. A letter-by-letter reveal (catalog #5) would call the same ticks per character, with the 150 ms rule thinning them.
- **Count-up ticks and a marker squeak for strokes** wait for those effects (catalog #4, #8).
- **A project's own sound in place of a library one** (`sfx/whoosh.wav` overriding the built-in) is not looked up. A project's sound plays through `sfx <file>`.
