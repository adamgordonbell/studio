# Sound effects cued by graphics

The creators surveyed for the effects catalog put a whoosh, pop, click or hit under almost every graphic entrance, mixed under the voice. Studio can do the same. With `sfx: auto` in `studio.yaml`, each graphic event the planner places gets a default sound, timed against what the picture does. Every sound is mixed into one sound-effect bus under the voice. It is off unless a project or a cue turns it on.

```yaml
# studio.yaml
sfx: auto # every graphic event gets its default sound (absent or `off`: none)
sfx-level: -20 # optional: each sound's level against the voice, in dB (the default)
```

```
**Every September I race** my friend Malcolm.
> [1]: type "EVERY SEPTEMBER / I RACE" style=front            # whoosh, pop, tick: the defaults
> [1]: type "EVERY SEPTEMBER / I RACE" style=front sfx=off    # this block in silence
> [1]: type "EVERY SEPTEMBER / I RACE" style=front sfx=ding   # one ding instead of the defaults
> [1]: sfx riser                                              # a one-off sound, ending on the word
```

## The defaults

| Graphic event                                                                    | Sound                                                        | Timing                                                                                  |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `type` block, its first word                                                     | `whoosh-short`                                               | peaks 60 ms into the word's entrance, so it starts about 3 frames before the word shows |
| `type`, a big (hero) line                                                        | `pop` on its first word                                      | the pop's transient lands 1 frame before the word shows                                 |
| `type`, a later small line                                                       | a tick on its first word (`tick-1..3` in turn, 5 dB quieter) | as the pop                                                                              |
| punch-in: a cut to a tighter camera (`camera static zoom=`), a `jump`            | `hit`                                                        | 1 frame before the cut                                                                  |
| a switch between recordings that is not a cut                                    | `swipe`                                                      | peaks on the switch's midpoint                                                          |
| `shot`, `img`, `overlay`, `stack`, `sequence`, `compare`                         | `whoosh`                                                     | peaks 120 ms into the entrance                                                          |
| `title`, `title-card`, `name-card`, `lower-third`, `info-card`, lists, `graphic` | `whoosh-short`                                               | as above                                                                                |
| `badge`, `logo`, `confetti`                                                      | `pop`; a picture-in-picture gets `pop-low`                   | on the entrance                                                                         |
| deck: a `slide` change                                                           | `whoosh`                                                     | peaks 120 ms after the cue fires                                                        |
| deck: a `click` or `step`                                                        | `click`                                                      | on the cue                                                                              |

A cut back to a wider camera, a slow zoom, captions and the type's exit make no sound. The table is `src/sfx/cues.ts`, by kind: a photo card or screenshot whooshes like a cutaway, a stat, typed title or chart gets the short whoosh of a card, a collage or tag pops, a `mark` clicks. A graphic the table does not name gets the short whoosh. A block's own `sfx=<name>` plays on any component.

## Overrides

- **Per cue: `sfx=auto|off|<name>`** works on any verb, like `behind=`. `off` silences that block. A library name replaces the block's defaults with that one sound on its entrance. `auto` gives the block its defaults when the project has `sfx:` off. On a camera cue (`> [3]: camera static zoom=1.2 sfx=swipe`) it sets the punch-in's sound. On a deck cue (`> [2]: slide intro sfx=off`) it sets the slide change's sound.
- **One-off sounds: `> [n]: sfx <name>`.** This plays a sound at the anchor's word, `pad=` and `vol=` as on any cue. A name that is not a file of the project's but is a library sound goes on the bus: its hit lands on the word (1 frame early), so a `riser` builds up to the word and ends on it. A project file (`sfx cha-ching` for `media/cha-ching.mp3`) plays as before, at `vol=`, outside the bus.
- **A slide's frontmatter `sfx:`** (msm-spec.md § Slide decks) still plays its own files. A default never lands within 150 ms of one of those, or of any project-file `sfx`.

## The library

`sfx/library/` has 13 sounds: `whoosh-short` (0.28 s), `whoosh` (0.5 s), `whoosh-long` (0.9 s), `swipe`, `pop`, `pop-low`, `click`, `tick-1`, `tick-2`, `tick-3`, `riser` (1.2 s), `hit` and `ding`. All are 48 kHz mono 16-bit WAV, 548 KB in all.

`sfx/generate.py` (a uv script) makes them all from noise and sine waves with fixed seeds. A whoosh is noise through a band-pass sweeping up and back. A pop is a sine falling fast in pitch. A hit is a kick-like falling sine, slightly saturated. The ding uses a struck bar's inharmonic partials. No recording or third-party sample is involved, so there is no licence to track. Each sound is normalised to the same loudest 100 ms (-12 LUFS, K-weighted) with its peak under -1 dBFS. `sfx/library.json` records each one's length and `peakMs`, the moment it is heard, which is what a cue lines up. To change a sound, edit its function, run `sfx/generate.py`, and commit the script, the WAVs and the JSON together.

## The mix

Compile (`applySfx` in `src/sfx/index.ts`, after the plan) collects the cues, places them and mixes them into `out/sfx/sfx-<hash>.wav`. That is one mono file the length of the video, added as one audio entry on its own `sfx` layer. It is remade only when a cue, the level, the voice or the library changes. Both renderers, `--range`/`--changed` and both previews play it like any other sound. The native preview mixes the composition's audio entries with the export's own filter graph (`renderer/src/bin/studio-preview/audio.rs`), and Remotion's `AudioEntry` plays the file. So the preview has the effects too.

- **Level.** Each sound plays so that its loudness, spread over a 3 s short-term window, is `sfx-level` dB (default -20) under the voice's integrated loudness. The voice is measured from the composition's first sound with ffmpeg's ebur128 once per file and kept in `out/sfx/voice-loudness.json`. With no voice, -16 is assumed. Ticks sit 5 dB lower, clicks 3 dB and `whoosh-long` 2 dB. Nothing ducks the voice. The effects are short and sit under it, so the voice keeps its level and the sounds never cover a word.
- **Speech comes first.** Each sound's loudest 100 ms is held at least 9 dB under the loudest 100 ms of speech within 300 ms of it. A sound that would be louder is turned down, never up. The voice is never ducked: the effect gives way. The voice is read from a mono copy in `out/sfx/`, made once per voice file.
- **Spacing.** No two sounds are heard within 150 ms of each other, measured between the moments they hit. A whoosh or swipe gets 250 ms, so a hit does not land inside its noise. At most 4 defaults play in any 5 s, the reference videos' density near graphics. An explicit cue always stays and counts toward the 4. Between two defaults the more prominent one stays (a hit, then a pop, then a whoosh, then a click, then a tick), and on a tie the earlier one. The compile line counts what was left out.
- **Variation.** Each hit is played up to ±1 semitone off pitch (varispeed, so a little longer or shorter) and up to ±1.5 dB off level. The amounts are seeded from the sound and its time, so a recompile sounds the same, and two pops a second apart do not.
- **Ceiling.** The bus is soft-limited at -1 dBFS. Compile warns if that takes more than 1 dB off anything.

Compile prints one line, for example `sfx: 10 sounds (10 from graphics, 0 cued), 1 left out (too close to another, or too many in 5 s), 2 turned down to clear the speech; 20 dB under the voice (-14.2 LUFS)`. It writes `out/sfx/cues.json`: each sound's hit time, start, cause, playback rate, gain and any speech clearance, plus what was left out.

### Measuring it

```bash
sfx/measure.py <out>/sfx/cues.json [--mix out/<script>.mp4] [--json report.json]
```

This prints the voice's and the bus's integrated loudness, and for each cue the bus's 3 s short-term loudness against the voice, its loudest 100 ms against the voice's loudest 100 ms nearby, and the density (closest pair, most hits in 2 s and 5 s). With `--mix` it also prints what the effects add to the render's loudness.

The worked example is `examples/kubecon-promo/kubecon-sfx.md`. It is `kubecon-type.md` with `sfx=auto` on its four `type style=front` blocks and its punch-in, while the project leaves `sfx:` off, so the example's other scripts stay silent. Render it with `just motion render kubecon-promo` and `STUDIO_SCRIPT=kubecon-sfx` (or `studio render kubecon-sfx` inside the project). `sfx: auto` in `studio.yaml` would give every script the same defaults.

On that script (33 s; voice -14.2 LUFS), the defaults give 10 sounds. One whoosh is left out, 173 ms before a pop. Two pops are turned down 3 dB to clear the speech.

- **Level.** The lone punch-in hit measures -19.3 dB short-term against the voice. Where type cues come two or three to a 3 s window they sum louder: -15.0 to -20.2 against the voice's own short-term loudness there, median -17.2.
- **Speech.** Each hit's loudest 100 ms sits 9.0 to 14.0 dB under the loudest speech within 300 ms of it.
- **Density.** The closest two hits are 420 ms apart, with at most 3 in any 2 s and 4 in any 5 s.
- The effects do not move the render's integrated loudness (-14.2 LUFS with and without). That figure says little about short, sparse sounds.

A blind review of the numbers from the first pass found three things. One block ran 8 sounds in 5 s, twice the reference. A whoosh sat 173 ms in front of a pop. Two cues were within 6 dB of the speech. Those became the density cap, the 250 ms whoosh gap and the speech clearance.

### Against the reference videos

Sixteen hits were measured at graphic onsets in the catalog's reference clips (Fireship, NetworkChuck, DOAC shorts, Mrwhosetheboss, Veritasium, Matt D'Avella). A hit's level is estimated as the power above the speech just before it, so the numbers are approximate. Hits ran 10–270 ms (median 113). Their loudest 100 ms sat a median 3.6 dB _over_ the voice's integrated loudness, about -11 dB in 3 s short-term terms. The default here is about 8–10 dB quieter than those creators: under the voice, as the brief asked. `sfx-level: -12` comes close to their level. Timing against the picture was too noisy to read from mixed audio. The 1-frame lead is the editor's habit the catalog gives.

## Not done

- **Typewriter ticks per letter.** `type` reveals word by word (or line by line), so the ticks are per word or line. A letter-by-letter reveal (catalog #5) would call the same ticks per character, with the 150 ms rule thinning them.
- **Count-up ticks and a marker squeak for strokes** wait for those effects (catalog #4, #8).
- **A project's own sound in place of a library one** (`sfx/whoosh.wav` overriding the built-in) is not looked up. A project's sound plays through `sfx <file>`.
