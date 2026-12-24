# Where the build puts a cut

`descript build` finds the words a draft keeps, then decides where the clip around them starts and ends. This page is the second part: how each edge is placed and why. Code: `lib/build/place-edges.ts` runs the stages in `lib/build/start-edge.ts` and `lib/build/end-edge.ts`. What a bad cut sounds like is the lints' subject (`tau-cut-sound`, `tau-suspect-seam`); both sides measure with `lib/snap-boundaries.ts`, so they cannot disagree.

## Rules

1. **Only a real cut is placed.** Clips that run on from each other are merged first (`lib/build/merge-clips.ts`). What is left between two clips is a cut, and its two sides are placed apart from one another.
2. **Place on the kept speaker's track.** On the mix, another speaker's voice hides the quiet beside the kept word. On the word's own track the quiet is there, and usually near.
3. **Carry the pause by everyone's.** How much of the pause goes with a clip is a different question. It ends at the next sound of any voice, or the clip would take in words that are not its own.
4. **The pause goes with the end of the clip before**, up to 2 s. A start takes none. `edit silence` then sets the pauses to one length.
5. **Never play a word the draft cut.** Every stage stops at the word next door. A cut with no quiet inside that bound stays loud, and `tau-cut-sound` reports it for a person.
6. **One recording at a time.** An edge is judged by the tracks of the recording its clip plays, never by another at the same number of seconds (`cli/edge-sources.ts` gives one `RecordingSound` per recording).

## An example

Two people overlap. The kept line is the guest's, "There you go."

```
host    … look,  5505.79–5505.88          he  5506.25 …
guest                There  5505.82–5505.94    you   go.
```

On the mix there is no quiet anywhere near "There". On the guest's track there is silence right before 5505.82, and the clip starts there. The host is heard under it: that is what was said. No pause is carried, because the mix is never quiet.

## The stages

Each stage reads the edge the one before it left. The lists `START_STAGES` and `END_STAGES` are the order, with the reason for each place in it beside them. `BUILD_EDGE_DEBUG=1` prints which stage moved each edge.

| End of a clip | |
|---|---|
| `word` | the end of the word's tile; with no labels, of the word by level on its own track; with no track, on the mix |
| `pause` | out through the silence and noise tiles after it |
| `trail` | on through the quiet, by level |
| `guard` | back to the start of the next word |
| `retreat` | off the first frames of that word |
| `slide` | still loud: on to the nearest breath |
| `refill` | after a slide: out through the pause at that breath |
| `next-sound` | back before another track's sound, when the word was over well before the edge |
| `says-word` | on to the middle of the word, if it is still before that |

| Start of a clip | |
|---|---|
| `word` | the start of the word's tile, or by level as above |
| `guard` | in to the end of the word before |
| `retreat` | off the last frames of that word |
| `slide` | still loud: back to the nearest breath |
| `at-word` | in to the word, off a breath or noise that its tile starts on |
| `says-word` | back to the middle of the word, if it is past that |

`says-word` moves few edges. A clip's text is the words whose middle, by the transcript, it plays. Where the transcript and the sound disagree, an edge on the sound can leave its own word out of the text: the word is heard, and the composition does not say it.

`next-sound` and `at-word` are there because a tile follows the transcript's times, which can stretch a word over the pause after it or the noise before it ([word-boundary-tiling.md](word-boundary-tiling.md#limits)).

`slide` is on by default. `--no-refine-loud-cuts` turns it off; `resolveRefineOpts` in `cli/plan-build.ts` has the flags that tune it.
