# Validity and drift

The one invariant between a clip's text and its recording's words, which operations can break it, and which check sees what. Read this before changing a recording's words, a sequence's words or a clip's text.

What the app itself checks, when, and what happens when it fails: [document-format.md → What the app checks](document-format.md#what-the-app-checks). `lib/app-validate.ts` is that check, ported.

## The invariant

For every clip with sound, in every scene (composition, transcript, track, pinned layer):

> **The clip's `text.string` must pair, word for word and in order, with the words of `mediaRef.voiceover.metadata.alignment` that lie at least half inside `[offset, offset + duration]`.**

One clip that breaks it is enough: the app refuses every edit in the document.

The half-inside rule decides which clip a word on a cut belongs to, and gives it to exactly one. `wordsInSpan` (`lib/word-slice.ts`) is ours. Keeping only words that lie wholly inside is wrong: it drops the words on both sides of a cut. What a clip's text is made of, and its laws: [text-and-rollup-laws.md](text-and-rollup-laws.md).

### Each layer is checked against its own words

The check runs on one clip against the alignment of the recording that clip cites. It never compares a track with the sequence, or the sequence with a composition. So word counts differ between layers, by design:

- a **track** has every word transcribed from its recording, also those said under the other speaker;
- the **sequence** has the tracks merged, and leaves out some words said under another speaker ([app-rollup.md](app-rollup.md#words-the-merge-leaves-out-though-nobody-talked-over-them));
- a **composition** shows a slice of the sequence, so it has the sequence's words.

An edit that silences ten words on a track may take none from the sequence, because the merge had already left them out. When a check reports drift, note which layer the clip is on: that says which word list it was held to.

## What must change together

| Field | What it holds | Written again when |
|---|---|---|
| the sequence ref's `alignment` | the merged words of all its tracks | a track's words change in number or spelling, or a track's clips change |
| the sequence ref's `alignmentSource` | which clip of which track each stretch of the sequence comes from: contiguous `{offset, duration, sceneId, tauId}` | with the row above. The app does not make it again |
| the sequence transcript's `text.string` | the sequence's text | with the first row, from the same word list |
| `text.string` of every composition clip on the sequence | that clip's slice of it | whenever the words under the clip change |
| a track ref's `alignment` | the recording's own words, shared by every sequence that uses the recording | a word fix (`setTrackWords`), or a repair |
| the track transcript's `text.string` | the recording's text | the track's words change in number or spelling; not for times alone |

`rebuildSequenceAlignment` (`lib/store/handlers/sequence.ts` over `lib/store/sequence-alignment.ts`) writes the first four from one word list. An operation does not write them itself: it changes a track and puts a rebuild for each sequence of that track after it in the batch. `applyEdits` refuses a track cut with no rebuild.

`alignmentSource` is not advisory. "Shorten word gaps" looks a time up in it and passes the `sceneId` and `tauId` it finds straight to a track lookup. An entry with another shape, or with an id that no longer exists, throws `"no track for id"` and takes the whole editor down when the composition has `features.shorten_word_gaps`. Lint `seq-alignment-source-schema` guards the shape and `comp-shorten-gaps-flag` the flag.

## A track can already be in many clips

An operation that takes a stretch out of a track must not treat the track's first clip as the whole of it: an earlier silence leaves `[audio, spacer, audio]`. The text of a new piece is carved from the words of the clip it replaces, so a piece that reaches past that clip gets too few words. Go through the track's clips, and make one `replaceTau` for each clip the stretch touches, within that clip's span. A stretch that falls in a spacer is already gone. `lib/remove-continuers-edits.ts` is the pattern.

## What is safe

- **Shortening a word's end time.** The words and their order stay. A word that would move to another clip by it is left as it was (`safeEnds`, `lib/load-heals.ts`).
- **Splitting or shortening a clip** through `replaceTau`: each piece's text is carved from its own words. On a track, with the rebuild.

## What is not

- Writing a sequence's `alignment` alone, with other words than it had.
- Adding or removing a word on a track without its transcript's text and a rebuild of every sequence that uses the recording.
- Making word start times go backwards. The pairing walks the words in order.
- Pairing a clip's new words with its old text. That keeps the old words. Carve the text from the words.

## Which check sees what

| Check | Compares | Where it runs |
|---|---|---|
| `appWouldReject` (`lib/app-validate.ts`) | the document, by the app's own rules | the save gate, for problems the loaded document did not have; `descript validate`; before an import; before each save of the FST editor |
| lint `tau-text-drift` | each clip's text with its words, all layers | `descript lint`, the save gate, the Problems panel |
| `validateDocumentDeep` (`lib/transport/validate-project-lib.ts`) | the structure, and text with words in **track scenes only** | every load and import; every save, for problems the loaded document did not have |
| `validateDrift` (`lib/validate-drift.ts`) | clip text with what we would write today | a note at save, never a refusal; tests. It counts text that only our merge would write otherwise, so a healthy project can have a few |
| lint `seq-text-unpairable` | whether a sequence's text pairs with its words at all. When it does not, `resolveProject` reads the sequence as a fresh roll-up of its tracks and does not say so; `dump --sequence` refuses | `descript lint`, the panel |
| lint `seq-stored-vs-rebuilt` | a sequence's stored words with its tracks | `descript lint`, the panel |

`tau-text-drift` is close to the app's rule and not a copy of it: it has no tolerance at a clip's edge and folds accents differently. Where the two disagree, `textProblem` (`lib/app-clips.ts`) is what the app does.

### Consistent is not complete

All but the last row compare text with words inside one layer. They cannot see a sequence that is missing words its tracks have, because its text was written from that same short list: both sides agree. Such a project looks healthy in the app, and draft lines fail to place on words anyone can hear. Only `seq-stored-vs-rebuilt` compares the sequence with its tracks. A clean `tau-text-drift` does not say a sequence is whole.

`validity.isAlignmentValid` says nothing either way. Each of our edits clears it, so that the document does not claim what was not checked, and the app checks the document whatever it says.

## `--force`

`--force` turns a refusal at load or save into a warning. The next edits then carve text from the broken state, and it gets worse. Find what broke the pairing instead. The use left for it is a snapshot of a broken state for debugging.
