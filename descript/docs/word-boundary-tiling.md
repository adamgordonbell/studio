# The tiler: what it does, how good it is, what is not known

`python/tile.py` finds each transcribed word in the sound, and says what the gaps between words are. It does not transcribe: the words come from Descript. The result is a **labeling**: every instant of a recording is `word`, `silence` or `noise`, with no holes and no overlaps.

It has been tuned by ear and by a small set of hand labels. No test says where it puts a boundary. Read [Limits](#limits) before building on it.

- How labels are made and cached: [labels-pipeline.md](labels-pipeline.md)
- The file, field by field: [labels-format.md](labels-format.md)
- Running the measuring tools: [python/README.md](../python/README.md)

## The stages

In: one track's audio and its words with Descript's times. Nothing else: no second transcript, no other track.

1. **Chunks.** The word list is split at pauses into stretches of about ten minutes, each read alone.
2. **Frames**, 100 a second: loudness, a neural voice detector (Silero VAD), spectral flatness. Each is speech, not speech, or silence.
3. **Bursts.** Runs of speech frames the voice detector doubts are dropped. In the rest, a burst is what is loud beside its own neighbourhood's peak.
4. **Words onto bursts**, in order, with side paths for a soft word beside a loud one, a word whose mark is far too long, a drawn-out word, and words that share a burst.
5. **Order.** The transcript's order wins. No word is left with no time.
6. **Cover.** Words and gaps become one list with shared boundaries.
7. **Edges**, at 5 ms. An edge beside a real pause goes out to where the sound ends, and is padded (20 ms before a word, 15 ms after). A gap that never gets quiet is not a pause: the two words meet at its lowest point.
8. **Noise.** Inside a gap, 40 ms or more of sound well over the floor and near the speech level is `noise`: a breath, a laugh, a word the transcript missed.
9. **Edge fields.** What is beside each edge (`startKind`, `endKind`), and how quiet it gets there (`startDb`, `endDb`).
10. **Agreement** with Descript's own marks (`sttOk`).

A second program, `python/imprint_fill.py`, then compares each filler's sound with clear examples of the same word in the same track (`imprintOk`).

The reasons for each step are in the docstrings of `tile_full`, `refine_edges` and `mark_noise`. `ALGO_VERSION` names the version; changing what comes out means changing it.

In TypeScript a labeling is a `Tiling` (`lib/tiling.ts`). `lift` puts it on the sequence's clock, splitting tiles at cuts. `combine` folds the tracks into one: `word` where anyone speaks, `silence` only where everyone is silent.

## What reads labels, and to decide what

| Reader | Decides |
|---|---|
| `build` ([snap-cut-points.md](snap-cut-points.md)) | where each cut starts from, and how much pause goes with the clip |
| spreads (`lib/spread-edits.ts`) | the edge of the phrase to move |
| fillers: `tau-filler`, `remove-fillers`, `problems resolve --mute` ([filler-removal.md](filler-removal.md)) | which are fillers, which are safe to cut in a batch, how much is cut; how far a mute may reach (its quiet is measured from the sound, not read from `startDb`) |
| slivers (`lib/fst/absorb.ts`, `lib/pause-piece.ts`) | whether a scrap between clips is a pause |
| `descript edge`, `mute`, `cut` by word (`lib/edit-points.ts`) | the times offered |
| `tau-cut-sound` | nothing: the level decides, and labels only say which word was cut |
| the editor's label lane | nothing: it draws them |

`tau-suspect-seam`, `tau-crosstalk` and the silence trim measure the sound themselves, so a wrong label cannot hide a bad cut from them.

## How good it is

**The evidence** is 18 short clips labelled by hand: one episode, two speakers, one audio chain (gated and enhanced). They hold 236 boundaries, 74 of them beside a pause. The clips are not in the repo, and no test uses them.

The current version (`tile-v15`) on those clips, counted after taking out each tool's constant offset:

| | Tiler | Descript's marks |
|---|---|---|
| beside a pause: more than 100 ms off | 3 of 74 | 17 of 74 |
| beside a pause: more than 200 ms off | 1 of 74 | 9 of 74 |
| beside a pause: 90% are within | 28 ms | 279 ms |
| between two words: more than 100 ms off | 11 of 162 | |
| between two words: 90% are within | 75 ms | |

These come from a rewrite of the metric in `python/eval_bounds.py`, not from a run of that script. The one severe miss is a word tile a second too long. An earlier version placed that word right; a later change to the floor lost it, and nothing noticed.

**Checked once, by ear, and not kept as a test**: 19 of 153 filler tiles were wrong in one review, which is why the confidence check exists; 39 of 45 noise islands were the speaker's own voice, mostly laughs, and 6 were words the transcript had dropped; 29 of 29 fillers rescued by sound were right.

**What the tests hold**: words come out in order, none of zero length (one five-second clip, `test/tile-word-order.test.ts`, only where `python/.venv` exists); a `Tiling` stays a cover (`test/tiling.test.ts`); files are read or refused as they should be. The readers' tests take labels as given.

## Limits

**Level thresholds follow the audio chain.** Each one in the tiler has been changed at least once because a recording processed another way broke it: a noise gate that marked everything, then one that marked nothing for ten weeks; pauses that never reached the floor on one kind of mastering. Each was found by ear, or by a count that looked wrong. How the present ones do on a raw track, or on a third speaker, is not known.

**"Over the floor" is an absolute level on processed audio.** The floor is a low percentile of the track, but not under a fixed minimum. A gate or a denoiser makes the pauses digital silence, so the minimum is what is used: −80 dBFS. There `freeDb` 10 (`labels-contract.json`) means −70 dBFS, and `candDb` 30 means −50. On a raw track the same numbers are over real room noise and mean something else.

**"Is this edge free" has two answers.** `lib/edge-freedom.ts` makes the caller say which.

- *By neighbour*: the tile beside the word is not a word. The editor draws by this.
- *By level*: the sound within 20 ms of the edge gets under `freeDb`. The filler path decides by this.

They disagree on 5-7% of edges on current labels, and on 10-26% on labels from older versions. Neither means "a cut here is clean". One frame of 5 ms is enough for the level, so a stop consonant can pass. About three in ten of the fillers it calls free have a word right beside them, and most of those dips are shorter than 30 ms. The neighbour can be silence while the word's tail still sounds in it.

**`sttOk` is false on about 40% of words.** It asks whether one mark of Descript's, with the same text, lies over the tile. It fails mostly where two words touch and on very short words, where neither side is exact. So it is no measure of a word's tile in general. Two things read it, both for fillers only: the confidence that keeps a filler out of a batch (`lib/filler-detect.ts`; it fails 15-19% of candidates), and the choice of examples in the imprint pass. Do not use it for other words without checking it on them first.

**Silence and noise have no ground truth.** Bleed from the other microphone counts as silence, by design. A laugh or a breath under the gate does too.

**A wrong word tile looks like a right one.** The known shapes: a scrap of silence near the word, a tile over the word and its neighbour, a tile stretched over the pause after the word, and a final "s" left outside. `build` has a stage of its own for the stretched ones.

**Old labels are used.** A track keeps its labels until its words change or someone runs `descript label --force`, whatever version made them, and a file from before versions were recorded reads as `unknown-origin`.

## Work needed, measurement first

Until the first two are done, a change to the tiler cannot be told from a loss.

1. **Make the score a guard.** Keep the hand-labelled clips somewhere durable, and score every new `ALGO_VERSION` on them, with the result kept.
2. **More truth.** Clips from another speaker and another audio chain, one of them raw.
3. **Mark which edges are free**, per edge, in those clips. That settles the two definitions, or shows that a third is needed (a shortest quiet, say).
4. **Try the level thresholds on a raw track**, where the floor is a real one.
5. **Truth for silence and noise**: what a cut must not land in.
6. **Final fricatives** ("s", "z") left outside the tile.
7. **A rule for old labels**: when to tile again, and what may still read them.
8. **Tiles of ordinary words, checked by hand**, before `sttOk` is used for more than fillers.
9. **Count the wrong filler tiles again.** The 19 of 153 is from a much older version.

## Measuring

```bash
export SNAP_EVAL_DIR=<dir>                                      # your own clips; none ship with the repo
uv run --project python python python/label_ui.py               # drag word edges in the browser, save
uv run --project python python python/eval_bounds.py            # score every tool against them
```

Layout of the directory, and how to pick clips: [python/README.md](../python/README.md). The score counts edges beside a pause apart from those between two words, takes out each tool's constant offset, and calls an edge over 100 ms off gross and one over 200 ms severe. Neither `sttOk` nor edge freedom is scored.
