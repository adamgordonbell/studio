# Descript docs

Start with the concepts: they are the words every other page uses. Commands are not listed here: `just descript help`.

A page belongs here if it says how something is, or why. Work logs and dated investigations do not. Add a row when you add a page.

## The concepts

| Page | Answers |
|---|---|
| [document-format.md](document-format.md) | What is in a Descript project? Its four layers (raw file → track → sequence → composition), field by field |
| [coordinate-system.md](coordinate-system.md) | Which clock is this time on, and how do I get to another? |
| [text-and-rollup-laws.md](text-and-rollup-laws.md) | What is a clip's text, and a sequence's, and what must every edit keep? |
| [places-and-addresses.md](places-and-addresses.md) | Where is a finding, once the cut has moved? Which timeline does an edit mean? |
| [edits-and-undo.md](edits-and-undo.md) | What is an edit, what does its History row keep, and what does undo give back? |
| [editor-sync.md](editor-sync.md) | How do the editor's page and its server stay on the same document? |
| [labels-pipeline.md](labels-pipeline.md) | How are word labels made? |
| [labels-format.md](labels-format.md) | What is in a labels file, and when may it be used? |
| [validity-and-drift.md](validity-and-drift.md) | When does the app refuse a document, and which check sees what? |
| [architecture.md](architecture.md) | Where does code go, how is an edit applied and saved, how do I add an operation? |

## Known limits, and work still open

| Page | Answers |
|---|---|
| [word-boundary-tiling.md](word-boundary-tiling.md) | How does the word tiler work, how good is it, and what is not known? |
| [lints.md](lints.md) | What is settled about lint rules, findings and repairs, and what is not? |

## Text and Descript

| Page | Answers |
|---|---|
| [clean-into-descript.md](clean-into-descript.md) | How does a cleaned transcript go back onto the recordings? |
| [episode-sources.md](episode-sources.md) | What are an episode's recordings, and when are its draft and composition in step? `data.toml`, `check`, `sync`, `pull`, `apply`, a sequence recorded late |
| [match-pipeline.md](match-pipeline.md) | How does `build` find a draft line in the audio? |
| [snap-cut-points.md](snap-cut-points.md) | Where does `build` put each cut, and why there? |
| [comp-roundtrip.md](comp-roundtrip.md) | How do I edit a finished cut as text? `comp-pull`, `comp-push`, `apply` |
| [logical-segments.md](logical-segments.md) | What does the optional `--segments` pass write? Nothing reads it yet |

## Cleaning a cut

| Page | Answers |
|---|---|
| [tidy.md](tidy.md) | How do I clean up an episode in one pass: fillers, long pauses, thoughts run together? The page to judge, and the marks |
| [pause-rubric.md](pause-rubric.md) | Which long pauses stay, and which are shortened? |
| [filler-removal.md](filler-removal.md) | How do I do a light filler pass? Which fillers are safe to mute or cut in a batch, and what goes wrong? |
| [filler-rubric.md](filler-rubric.md) | Which likes and rights do no work, and which to keep? |
| [crosstalk-turns.md](crosstalk-turns.md) | When is an overlap crosstalk, and which way is it spread? |
| [spread-crosstalk-test.md](spread-crosstalk-test.md) | How do I try the crosstalk batch on a fresh project? |
| [fix-runs.md](fix-runs.md) | Which fixes run by themselves, how is a type undone, what is not guaranteed? The return gate too |

## The editor (FST)

| Page | Answers |
|---|---|
| [folded-source-timeline.md](folded-source-timeline.md) | What do the two lanes show, and how is it drawn? Begin here |
| [fst-triage-design.md](fst-triage-design.md) | What is in the Problems panel, in which tier, and what are the keys? |
| [audition-design.md](audition-design.md) | What does playing an armed stretch do? |
| [questions.md](questions.md) | How does an agent ask about a row, and read the answer? |
| [spectro-lane.md](spectro-lane.md) | How does the spectrogram work? |
| [edit-latency.md](edit-latency.md) | What does an edit cost, and what keeps it fast? |
| [fst-offline-plan.md](fst-offline-plan.md) | How do I run it, and its browser tests, without Descript? |

## Sound and publishing

| Page | Answers |
|---|---|
| [music-beds.md](music-beds.md) | How do I lay music under a composition? Plans, score files, the kit |
| [wav-export.md](wav-export.md) | How is a composition rendered to WAV here, and how close is it to the app's? |
| [chapters.md](chapters.md) | How do headings become podcast chapters, and when are their times wrong? |

## How the Descript app behaves

| Page | Answers |
|---|---|
| [app-rollup.md](app-rollup.md) | How do the app, and we, merge tracks into a sequence's text? |
| [ui-data-mapping.md](ui-data-mapping.md) | Which field is behind what I see in the app? |
| [descript-errors.md](descript-errors.md) | What does this error from the app mean? |
| [overdub-api-findings.md](overdub-api-findings.md) | How does AI speech work underneath `add-narration`? |

## Pictures and tests

| Page | Answers |
|---|---|
| [resolved-project-diagram.md](resolved-project-diagram.md) | How do the types fit together? Diagrams on one small project |
| [test-data.md](test-data.md) | Which fixture do I use for what? |
| [roundtrip-coverage.md](roundtrip-coverage.md) | What does exporting and importing a whole project keep? |

`images/` holds the figures the pages show.
