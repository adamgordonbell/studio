# Architecture

This codebase edits live Descript projects through an undocumented CRDT API. There's no staging environment: a save is live at once. A bug in an operation can corrupt a real project. What guards it is the dry run, the save gate (what it covers: "Key rules" in [CLAUDE.md](../CLAUDE.md)), a backup before a save through the store, and `descript revert` to take a recorded edit back. Separation of concerns is what keeps this manageable: each piece is small enough to understand, testable without network access, and isolated so that changes in one area can't silently break another. The boundaries described here aren't organizational preferences — they're load-bearing.

Companion docs: [coordinate-system.md](coordinate-system.md) for time math, [document-format.md](document-format.md) for the on-disk shape, [ui-data-mapping.md](ui-data-mapping.md) for what surfaces in the Descript UI, and **[validity-and-drift.md](validity-and-drift.md) for the alignment-text invariant — read this before any operation that mutates `mediaRef.voiceover.metadata.alignment` or rewrites a transcript tau's text, because parallel structures must stay byte-aligned or the whole document is flagged invalid.**

## Pipeline

Every command follows the same shape:

```
auth → fetch → resolve → compute Edit[] → applyEdits() → save (CRDT commit)
```

- **Auth**: extract JWT from Descript's Chromium cookie store
- **Fetch**: get the document via sparse_graph API (snapshot + linear commits)
- **Resolve**: build typed views (`ResolvedProject`) over the raw document
- **Operate**: compute edits (pure functions on resolved data → `Edit[]`)
- **Apply**: `applyEdits()` applies edits to the project (pure — handles cascade, markers, text derivation)
- **Commit**: `ProjectStore.save()` diffs against snapshot, posts CRDT commit

Operations never touch auth or transport. They receive `ResolvedProject` and return `Edit[]` — plain data describing what should change. See [store-layer-design.md](store-layer-design.md) for the full pattern.

## Concern areas

Five isolated concern areas, enforced by ESLint `no-restricted-imports` rules. Function signatures enforce boundaries — if a function takes `Tau[]` it can't access the API.

```
                    ┌────────────────┐
                    │   Foundation   │
                    │  types.ts      │  ← everything uses this
                    │  utils.ts      │
                    │  doc-helpers.ts │
                    └────────────────┘
                           │
       ┌───────────────────┼───────────────────┬──────────────────┐
       │                   │                   │                  │
  ┌────┴─────┐    ┌────────┴────────┐   ┌──────┴──────┐   ┌──────┴──────┐
  │  Audio   │    │      Text       │   │    Build    │   │  Transport  │
  │ lib/audio│    │   lib/text/     │   │  lib/build/ │   │lib/transport│
  │          │    │                 │   │             │   │             │
  │render    │    │formatted-word   │   │match-quote  │   │transport    │
  │audio-    │    │transcript-diff  │   │match-cascade│   │commits      │
  │ energy   │    │resolve-        │   │build-comp   │   │assets       │
  │trim-     │    │ formatted-words│   │             │   │projects     │
  │ silence  │    │embed-utils      │   │             │   │fetch        │
  │speed-    │    │                 │   │             │   │             │
  │ silence  │    │                 │   │             │   │             │
  └──────────┘    └─────────────────┘   └─────────────┘   └────────────┘
```

**Import rules (lint-enforced):**
- **Audio** cannot import transport, text, build
- **Text/LLM** cannot import transport, audio, build, or document model (types, doc-helpers)
- **Build** cannot import transport, audio, or text directly (uses lib-root re-exports for text-layer functions)
- Concerns at the same depth cannot import each other (audio ↔ text, audio ↔ build, text ↔ build)

### Why these boundaries

**Operations can't import transport** — an operation that fetches its own data needs auth, network, and a live Descript account to test. The silence and remove-continuers tests run in milliseconds with in-memory data. That's only possible because operations take resolved data in and hand mutations back, never reaching for the network themselves. An `AudioFetcher` callback is the seam: the operation says "I need this audio," the CLI layer decides how to get it.

**One place for an asset's audio** — the fetcher returns an asset's slot in the audio cache (`<assetGuid>.audio` under `STUDIO_AUDIO_CACHE`), and every consumer (the tiler, the build, the lints, the editor) reads that file. There is no per-project list of local files and no second code path for them. The slot is filled one of three ways:

- a download from Descript;
- the uploaded file itself, when it is on local disk: a symbolic link to it. If the file moves, the link is dead, reads as an empty slot, and the next fetch downloads;
- the uploaded file, when it is on a cloud mount (Google Drive, Dropbox, iCloud): copied in once, because reading it in place streams from the network. The copy is ordinary cache and is evicted when unused.

`descript create` fills the slot with what it uploads. For an existing project, name the files with `--source-audio <files|folder>` (build, swap, label; `--sources` on lint), or once in the episode's `data.toml` as `source_audio = [...]` under `[descript]`, which build reads by default and writes after the first save whose `--source-audio` files prove to be the uploads. A file is accepted only as the asset whose recorded size and MD5 it has, so another processing of the same recording (same length, same size) is refused. When the slots are already filled none of this runs.

**Text can't import document model** — text-layer files take strings/word lists and return the same. That means every text transform is testable with a string literal, reusable outside Descript, and immune to changes in the tau/composition structure. The moment a text file imports `types.ts`, every text test needs a document fixture and every type change ripples into text logic.

**Concerns at the same depth can't cross-import** — audio analysis and text processing evolve independently. If `trim-silence` imported text-layer internals, a change to text handling could break silence detection. These things have nothing to do with each other and the import graph should reflect that.

**Build can't import transport or concern directories directly** — build is already the most complex subsystem. It reaches text-layer functions through lib-root re-exports, not by importing `../text/*` directly. This keeps the lint rules enforceable: if build could reach into text internals, the boundary between "build uses text" and "build is tangled with text" would erode file by file.

**Narrow function signatures are the design, lint rules are the enforcement** — a function that takes `Tau[]` literally cannot call the API. A function that takes `string` literally cannot corrupt a composition. The lint rules catch the import-level mistakes; the signatures make the deeper coupling structurally impossible.

**Bridge modules** (`script.ts`, `script-convert.ts`) sit at the `lib/` root — they convert between text and document model, so they need both.

**Operation bridges** (`*-edits.ts` files) sit at the `lib/` root — they orchestrate across concerns, taking `ResolvedProject` and returning `Edit[]`.

## Operations and the store layer

Every operation is a pure function: `(ResolvedProject, ...args) → Edit[]`. The `Edit[]` describes what should change. `applyEdits()` applies the edits (handling cascade, markers, text derivation). `ProjectStore` handles I/O. See [store-layer-design.md](store-layer-design.md) for the full design.

Operations fall into three categories by what they edit:

| Category | What it edits | Edit types produced | Examples |
|----------|--------------|--------------------|---------|
| **Source operations** | Sequence tracks | `replaceTau` (track taus) | `remove-continuers-edits` |
| **Composition creators** | New composition | `addComposition` | `create-composition-edits`, `build` |
| **Composition editors** | Existing composition | `replaceTau` (composition taus) | `trim-silence`, `strikethrough-edits` |

Source operations edit track-level taus. `applyEdits()` detects this and cascades — recomputing resolved alignment and refreshing all dependent compositions. Composition editors take a resource provider (e.g., `AudioFetcher` for downloading audio) — the operation never knows about auth or transport.

**Layer-1 edit path.** A distinct case is `clean-into-descript`, which edits the **raw file** (layer 1 of [the four layers](document-format.md)), not a track cut. Its `setTrackWords` rewrites the source `MediaRef`'s `voiceover.metadata.alignment` — the shared STT word list — then rebuilds the sequence (layer 3) from the corrected words. Because layer 1 is shared, the rebuild must cover every sequence built on that source, or un-rebuilt ones go stale. It does not touch the layer-2 cuts or layer-4 comps; those re-resolve over the corrected alignment.

## CLI structure

Three entry points: `just descript <command>`, `just motion <command>`, `just prep <command>`.

Descript commands route through `cli.sh` to individual scripts in `cli/`:

```bash
# Project lifecycle
descript clone <project> [--name "..."]
descript backup <project>
descript import <file.debackup>
descript create <name> <videos...>
descript add-sequence <project> <name> --from <sequence> [--apply]   # new sequence, recordings already in the project

# Build (composition from draft)
descript build <project> --draft <path> [--name <name>] [--dry-run]

# Edit (always live)
descript edit silence <project> <composition>         # trim silence
descript edit silence <project> <composition> --speed 2  # speed up silence
descript edit remove-continuers <project>
descript edit apply-effects <project>      # legacy (skip when the dynamics chain is baked into the uploaded masters)
descript edit create-composition <project>

# Transcript cleaning is external (see clean-into-descript.md)
descript dump <project> --sequence --output <path>     # markdown out
descript replace-sequence-transcript <project> <path>  # cleaned markdown back in

# Composition management
descript copy-composition <project> <comp> [--name "..."]
```

All edits are live (CRDT commit to same project). Clone first if you need safety.

`create` (step 9) and `add-sequence` make a sequence the same way, through `lib/add-sequence.ts`: one track per recording, each a single clip over the whole file; an empty combined ref and transcript, filled by `rebuildSequenceAlignment` (the roll-up every later edit runs, current rule); and a passthrough composition named after the sequence. `add-sequence` takes the recordings an existing sequence's tracks play (`--from`, same order, same speakers) and none of what was done to those tracks; nothing already in the project changes. It is a dry run with the save gate unless `--apply`, and refuses a name a sequence or composition already has.

The CLI layer follows a consistent pattern: load project via `ProjectStore`, call the operation to get `Edit[]`, apply with `applyEdits()`, save via `ProjectStore`. Shared CLI helpers in `cli/shared.ts`: `resolveProjectId`, `pickProject`. Each command declares the flags it takes (`commandFlags`, `cli/flags.ts`); any other flag exits 2 before anything is read. `--comp`/`--composition` and `--seq`/`--sequence` are one flag each. A command that writes in one composition refuses (exit 2, names listed) when none is named and the project has several (`compositionOrExit`).

## Directory structure

```
descript/
  cli.sh                  # command router
  cli/                    # CLI entry points
    commands.ts           # the command manifest `descript help` prints
    shared.ts             # shared helpers (auth, picker, live edit flow)
    edit-project.ts       # descript edit <operation>
    build-project.ts      # descript build
    plan-build.ts, edge-sources.ts  # all a build reads, then its plan (also what swap runs); the sound and labels it reads
    clone-project.ts      # descript clone
    copy-composition.ts   # descript copy-composition
    ...                   # backup, import, info, dump, pull-take, sync-motion

  lib/
    # Foundation — shared types and helpers
    types.ts              # all type definitions
    utils.ts              # formatting, misc
    doc-helpers.ts        # small readers; passes on the makers and resolveProject
    resolve-project.ts    # raw document → tracks, sequences, compositions, words
    load-heals.ts         # what reading a document repairs in it

    # Bridge modules — convert between text and document model
    script.ts             # markdown ↔ ScriptSegment parsing
    script-convert.ts     # ScriptSegment ↔ Tau/Composition conversion

    # Operation bridges — return Edit[], orchestrate across concerns
    remove-continuers-edits.ts  # continuer detection → track edits, and the rebuilds they owe
    remove-continuers.ts        # detection logic (stateless, narrow TrackWord type)
    strikethrough-edits.ts      # ~~struck~~ markdown → blocked/kept tau edits (no LLM)
    apply-effects-edits.ts      # add compressor/limiter to sequences
    create-composition-edits.ts # new composition from sequence
    copy-composition-edits.ts   # deep-clone composition with ID remapping
    extract-edits.ts            # export keep-ranges for Motion Script
    active-words.ts             # the words of a recording that a track still plays

    # Concern: Audio (lint-enforced boundary)
    audio/
      render.ts              # renderAudio, buildTauMap, findSilentRegions
      audio-energy.ts        # high-res RMS energy, AudioFetcher callback, adaptive threshold
      trim-silence.ts        # silence detection → keep/cut regions
      trim-silence-edits.ts  # keep/cut → Edit[] (word snapping via formattedWords)
      speed-silence.ts       # silence detection → speed segments
      speed-silence-edits.ts # speed segments → Edit[]

    # Concern: Text (lint-enforced boundary)
    text/
      formatted-word.ts      # word extraction/normalization, text↔alignment pairing
      transcript-diff.ts     # Myers diff for the clean-into-descript lift
      resolve-formatted-words.ts  # formattedWords resolution + slicing
      embed-utils.ts         # embedding generation + cache (used by build)

    # Concern: Build (lint-enforced boundary)
    build/
      draft-model.ts         # the draft → its lines and pieces
      build-composition.ts   # locateSegments: the order of the matcher's passes
      speaker-route.ts, active-windows.ts, route-words.ts  # what a speaker's lines are searched in
      place-lines.ts         # each line through the cascade, in draft order
      rescue-fragment.ts, gap-bridge.ts, closest-take.ts, joined-line.ts, overlap.ts  # the passes after it
      line-outcome.ts        # what became of each line; the report and counts read off it
      match-cascade.ts       # the match tiers, in order (see match-pipeline.md)
      match-quote.ts         # text → text word matching, no network
      llm-match.ts           # the optional LLM tier (`--llm-match`)
      build-composition-edits.ts  # the outcomes → Edit[]
      build-clip.ts          # one clip: its span, lines, headings and edge words; joining two
      raw-clips.ts, merge-clips.ts, place-edges.ts  # a line's clips, the joins, where cuts land
      start-edge.ts, end-edge.ts, edge-sound.ts      # the stages of an edge, in order, and what they ask of the sound
      build-verdict.ts       # may the plan be saved, and what it replaces; the same for a dry run
      edge-inputs.ts, recording-sound.ts  # that sound: one value per recording, a voice per speaker in it

    # Concern: Transport (lint-enforced boundary)
    transport/
      transport.ts           # api(), auth, JWT, HTTP, error classes
      commits.ts             # CRDT commit posting
      assets.ts              # media download/upload/cache
      projects.ts            # list, import, editInPlace
      fetch.ts               # createBackup, fetchDocument, packageBackup
      public-api.ts          # Descript's official API (`export`)
      validate-project-lib.ts
      split-doc-for-commits.ts

    # Store, lint and the cutting UI's server side
    store/                   # Edit types, applyEdits(), ProjectStore (store-layer-design.md)
      apply-edits.ts         # the table of handlers, and what a batch does around them
      apply-context.ts       # what each handler is given: the document, resolved on demand, ids
      handlers/              # one file per family of edits
      make.ts                # the document objects we write, whole
      clip-text.ts, carve.ts # a clip's text from its words; the texts of a cut clip's pieces
      anchors.ts, finish.ts  # markers, cards and layers kept on their words; what a batch ends with
      sequence-alignment.ts  # the one write of a sequence's four structures, over:
                             #   partial-rebuild.ts, alignment-source.ts, stored-around.ts, track-reads.ts
    lint/                    # project lint rules (`descript lint`, the FST problems panel)
    fst/                     # FST edit primitives, revert, action log (folded-source-timeline.md)
    comp-roundtrip/          # comp-pull / comp-push (comp-roundtrip.md)

  client/                 # the FST browser client (TypeScript, bundled by esbuild)
  python/                 # the tiler and labeler (labels-pipeline.md), word-boundary eval tools
  docs/                   # design docs (you are here)
  test/                   # test suite
  reference/              # parked specs (remove-retakes prompt + eval)
  backups/                # .debackup snapshots (gitignored)
```

Thin re-export files at `lib/*.ts` (e.g., `lib/audio-energy.ts` → `export * from "./audio/audio-energy.js"`) preserve backward compatibility. All existing imports work without changes.

## Tau surgery and marker preservation

When edits split, shrink, or remove taus, markers (headings, card boundaries) anchored to those taus can get orphaned. `applyEdits()` handles this automatically using the mechanism in `lib/store/anchors.ts`, once per batch of edits:

1. `saveSourceAnchors` — record each anchor as a place in its source recording
2. Apply every edit
3. `reanchorSourceAnchors` — find that place in the final taus, so an anchor maps through whatever was removed
4. `cleanDanglingAnchors` — remove any anchors that couldn't be re-placed

Operations don't call these directly — `applyEdits()` does.

## Adding a new operation

1. **Decide the category** — source op, composition creator, or composition editor?
2. **Write a `*-edits.ts` bridge** at `lib/` root. It takes `ResolvedProject` and returns `Edit[]`.
3. **Register in `cli/edit-project.ts`** — add to the `OPERATIONS` map with `run` and `hasChanges`; its name and place in the order go in `PIPELINE_ORDER` (`cli/edit-plan.ts`), what it reports in `cli/edit-report.ts`
4. **Respect boundaries** — if your operation needs audio download, take `AudioFetcher` not jwt/projectId. If it needs LLM, import from `lib/text/`. Never import transport from a concern directory. The test for whether you got this right: can you test the operation with in-memory data and no network? If not, the boundary is wrong.
5. **Don't handle markers or cascade** — `applyEdits()` handles marker re-anchoring and composition cascade for track edits. Your operation just returns `Edit[]`.

## Key conventions

- All edits are live (CRDT commit). Clone first if you need safety.
- Operations are pure functions: `(ResolvedProject, ...args) → Edit[]`. They never mutate the project directly.
- `applyEdits()` handles marker re-anchoring, alignment invalidation, and cascade from track edits to compositions.
- Composition taus reference the **combined sequence mediaRefId** (or per-track mediaRefIds for duplicate-audio tracks).
- Heading levels survive round-trip via `#` prefix in marker text (e.g., `"## Section"`).
