# Descript Docs

## How it works

Programmatic editing of Descript projects via their CRDT API:

```
auth → fetch document → resolve → compute Edit[] → applyEdits() → ProjectStore.save() → live in Descript
```

All edits are live — changes appear in the Descript app immediately. Clone first if you need safety.

**The model:** a project is [four layers](document-format.md#the-four-layers) — raw file → track → sequence → composition. That section is the canonical reference; every other doc reasons in its terms.

Every `.md` in this directory is listed below (`ls docs/` is the check). Add a row when you add a doc. Design docs and references live here; work logs and dated investigations do not — keep those out of the repo. A plan stays once it is built only as the record of how the thing was built.

## Architecture & design

| Doc | What it covers |
|-----|----------------|
| [architecture.md](architecture.md) | Concern areas, import boundaries, directory structure, how to add operations |
| [document-format.md](document-format.md) | The Descript document: the four layers, taus, cards, alignment — the canonical reference |
| [coordinate-system.md](coordinate-system.md) | Three clocks (source, sequence, composition), FormattedWord, remapping, how operations use coordinates |
| [places-and-addresses.md](places-and-addresses.md) | Where a finding or a row is (a stretch of the recordings) and which timeline an edit means; the operations, laws and exceptions |
| [edits-and-undo.md](edits-and-undo.md) | What an edit is, what reads it, what its History row keeps, and what undo gives back to the byte; the exceptions |
| [store-layer-design.md](store-layer-design.md) | Edits-as-data pattern, `applyEdits()`, `ProjectStore` |
| [resolved-project-diagram.md](resolved-project-diagram.md) | Type relationship diagrams (ResolvedProject, tracks, sequences) |
| [validity-and-drift.md](validity-and-drift.md) | Validity, drift, and the alignment–text invariant (why `seq-alignment-source-schema` exists) |
| [ui-data-mapping.md](ui-data-mapping.md) | Descript UI names ↔ document fields |
| [match-pipeline.md](match-pipeline.md) | Quote-to-audio resolution: the match cascade `build` runs |
| [match-pipeline-design-axes.md](match-pipeline-design-axes.md) | A way to think about the match pipeline's design choices |
| [snap-cut-points.md](snap-cut-points.md) | Energy-snapped cut points — design + test cases |
| [word-boundary-tiling.md](word-boundary-tiling.md) | Word-boundary tiling: tooling, golden set, the edge-freedom roadmap |
| [folded-source-timeline.md](folded-source-timeline.md) | FST (the cutting UI) — spec, what was built, the planned shared envelope |
| [spectro-lane.md](spectro-lane.md) | The spectrogram lane in the FST source view |
| [audition-design.md](audition-design.md) | Audition range (Part 1: spec) + change preview (Part 2: open) |
| [edit-history-design.md](edit-history-design.md) | Edit history, changelog views, out-of-order unresolve — design |
| [fix-runs.md](fix-runs.md) | Automatic fix runs (`fix-run`), the fix-type table, undo by type (`revert --op`), the undo self-check, what is not guaranteed |
| [editor-sync.md](editor-sync.md) | How the editor's page and its server stay in step: the head, the page's six states, what each event does, the laws |
| [edit-latency.md](edit-latency.md) | Where an FST edit's time goes: the measured cost model, the share-path fix, undo on the optimistic path |
| [app-rollup.md](app-rollup.md) | The app's tracks → combined-transcript roll-up, ported: how it works, quirks kept on purpose |
| [text-and-rollup-laws.md](text-and-rollup-laws.md) | What a clip's text and a sequence's roll-up are: the rules every edit keeps, and where they stop |
| [wav-export.md](wav-export.md) | Rendering a composition to WAV locally, sample-matched to the app's export |
| [overdub-api-findings.md](overdub-api-findings.md) | The overdub (AI speech) API as observed, behind `add-narration` |
| [chapters.md](chapters.md) | Heading markers as podcast chapters: why marker times equal file times, when they do not, the output formats |

## Operating the tools

| Doc | What it covers |
|-----|----------------|
| [clean-into-descript.md](clean-into-descript.md) | Clean the transcript once, write it back at the track level (the canonical clean-into-Descript reference) |
| [filler-removal.md](filler-removal.md) | Filler detection, conf gate (low/rescued), pools, auto-apply, failure modes — the operational doc |
| [comp-roundtrip.md](comp-roundtrip.md) | Edit a frozen composition through markdown: `comp-pull` / `comp-push` / `comp-seams` |
| [music-beds.md](music-beds.md) | Music beds as pinned audio layers: plans, score files, the kit |
| [labels-pipeline.md](labels-pipeline.md) | How the per-track `.labels/` files are made |
| [labels-format.md](labels-format.md) | The `.labels/` file format: tile fields vs sidecar diagnostics (`sttOk`, `imprint*`, dips) |
| [logical-segments.md](logical-segments.md) | Coarse thought-group `logicalSegments` (the optional LLM `--segments` pass) |
| [descript-errors.md](descript-errors.md) | Reading Descript's errors: get the real exception from dev tools |
| [fst-triage-design.md](fst-triage-design.md) | Problems panel: To do / Done / History, the Fix · Check · Info tiers, and which rule goes in which tier |
| [questions.md](questions.md) | Questions on Problems rows: an agent asks (checkbox chips on a finding's row or a track point), the owner answers in FST, the agent reads `<set>.feedback.json` back |
| [crosstalk-turns.md](crosstalk-turns.md) | Crosstalk vs continuer rows by turn shape; the spread batch's direction rule, guards and limits |
| [spread-crosstalk-test.md](spread-crosstalk-test.md) | Fresh-project test recipe for from-scratch features (`spread-crosstalk`) |
| [fst-offline-plan.md](fst-offline-plan.md) | FST offline mode: `--offline`, `--state-dir`, the `/test/*` hooks, the browser suites (the plan as built) |
| [test-data.md](test-data.md) | Test fixture inventory (backups, drafts, goldens) |
| [roundtrip-coverage.md](roundtrip-coverage.md) | Test coverage for document round-trip fidelity |

`images/` holds the figures the docs embed.
