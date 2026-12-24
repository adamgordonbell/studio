# Architecture

This codebase edits live Descript projects through an undocumented CRDT API. There's no staging environment: a save is live at once. A bug in an operation can corrupt a real project. What guards it is the dry run, the save gate (what it covers: "Key rules" in [CLAUDE.md](../CLAUDE.md)), a backup before a save through the store, and `descript revert` to take a recorded edit back. Separation of concerns is what keeps this manageable: each piece is small enough to understand, testable without network access, and isolated so that changes in one area can't silently break another. The boundaries described here aren't organizational preferences — they're load-bearing.

Read with it: [document-format.md](document-format.md) for the document's four layers, [coordinate-system.md](coordinate-system.md) for the clocks, and [validity-and-drift.md](validity-and-drift.md) before any operation that changes a recording's words or a clip's text.

## Pipeline

Every command follows the same shape:

```
auth → fetch → resolve → compute Edit[] → applyEdits() → save (CRDT commit)
```

- **Auth**: extract JWT from Descript's Chromium cookie store
- **Fetch**: get the document via sparse_graph API (snapshot + linear commits)
- **Resolve**: build typed views (`ResolvedProject`) over the raw document
- **Operate**: compute edits (pure functions on resolved data → `Edit[]`)
- **Apply**: `applyEdits()` applies edits to the project (pure: it also carves text and keeps markers on their words)
- **Commit**: `ProjectStore.save()` diffs against snapshot, posts CRDT commit

Operations never touch auth or transport. They receive `ResolvedProject` and return `Edit[]`, plain data describing what should change ([below](#operations-and-the-store)).

## Concern areas

Four concern directories over a foundation at `lib/`'s root (`types.ts`, `utils.ts`, `doc-helpers.ts`, and the modules several concerns share), kept apart by ESLint `no-restricted-imports` rules (`eslint.config.ts`):

| Directory | What it does | May not import |
|---|---|---|
| `lib/audio/` | sound: energy, silence, rendering, mixdown | transport, text, build |
| `lib/text/` | strings and word lists: pairing, diffs, the roll-up rule, embeddings | transport, audio, build, store, the document model |
| `lib/build/` | a draft's lines found on tape, and cut there | transport, audio, text (it goes through modules at `lib/`'s root) |
| `lib/transport/` | auth, the API, commits | — |

More rules of the same kind:

- In `lib/store/` only `project-store.ts` imports transport; operation files and most commands go through `ProjectStore`.
- Only `lib/lint/` imports a lint rule's file. What an edit shares with a rule has a home in `lib/`.
- In `client/`, widgets never import each other ([CLAUDE.md](../CLAUDE.md#fst-web-client-client)).

### Why these boundaries

**Operations can't import transport** — an operation that fetches its own data needs auth, network, and a live Descript account to test. The silence and remove-continuers tests run in milliseconds with in-memory data. That's only possible because operations take resolved data in and hand mutations back, never reaching for the network themselves. An `AudioFetcher` callback is the seam: the operation says "I need this audio," the CLI layer decides how to get it.

**One place for an asset's audio** — the fetcher returns an asset's slot in the audio cache (`<assetGuid>.audio` under `STUDIO_AUDIO_CACHE`), and every consumer (the tiler, the build, the lints, the editor) reads that file. There is no per-project list of local files and no second code path for them. The slot is filled one of three ways:

- a download from Descript;
- the uploaded file itself, when it is on local disk: a symbolic link to it. If the file moves, the link is dead, reads as an empty slot, and the next fetch downloads;
- the uploaded file, when it is on a cloud mount (Google Drive, Dropbox, iCloud): copied in once, because reading it in place streams from the network. The copy is ordinary cache and is evicted when unused.

`descript create` fills the slot with what it uploads. A recording taken from another project (`create` or `add-media` with `--from`) keeps its asset guid, so a slot filled for that project serves this one too. For an existing project, name the files with `--source-audio <files|folder>` (build, swap, label; `--sources` on lint), or once in the episode's `data.toml` as `source_audio = [...]` under `[descript]`, which build reads by default and writes after the first save whose `--source-audio` files prove to be the uploads. A file is accepted only as the asset whose recorded size and MD5 it has, so another processing of the same recording (same length, same size) is refused. When the slots are already filled none of this runs.

**Text can't import document model** — text-layer files take strings/word lists and return the same. That means every text transform is testable with a string literal, reusable outside Descript, and immune to changes in the tau/composition structure. The moment a text file imports `types.ts`, every text test needs a document fixture and every type change ripples into text logic.

**Audio, text and build can't import each other** — they change for different reasons. If `trim-silence` imported text internals, a change to text handling could break silence detection.

**Narrow function signatures are the design, lint rules are the enforcement** — a function that takes `Tau[]` literally cannot call the API. A function that takes `string` literally cannot corrupt a composition. The lint rules catch the import-level mistakes; the signatures make the deeper coupling structurally impossible.

**Bridge modules** (`script.ts`, `script-convert.ts`) sit at the `lib/` root — they convert between text and document model, so they need both.

**Operation bridges** (`*-edits.ts` files) sit at the `lib/` root — they orchestrate across concerns, taking `ResolvedProject` and returning `Edit[]`.

## Operations and the store

```
operation        (ResolvedProject, ...args) → Edit[]     pure
applyEdits()     (ResolvedProject, Edit[]) → ResolvedProject   pure: all domain logic
ProjectStore     load / gate / save                      I/O
```

```typescript
const { project } = await store.load(projectId);
const updated = applyEdits(project, edits);
await store.save(projectId, updated);
```

- **Edits are data.** `lib/store/types.ts` is the full list, each type with what it does. Edits from several operations can be joined and applied once; an operation is tested on a fixture with no store and no network.
- **`applyEdits` never changes the project it is given.** It concentrates what every edit needs: text carved from words, markers kept on their words, checks on the batch. `applyEdits(.., { share: true })` gives the same document while sharing its unchanged parts ([edit-latency.md](edit-latency.md)).
- **`ProjectStore` has no domain logic.** `load` takes a snapshot; `gate` is what `save` would refuse on, so a dry run and a save ask the same code; `save` diffs against the snapshot, checks and commits.
- **An edit names its clip by id**, and each `TauSpec` (a new clip's span, text and settings) carries its own `mediaRefId`. That is what lets a composition of several sequences be edited: nothing stamps one source over all of its clips.

**`replaceTau`** is the basic edit: one clip by id becomes none, one or several. A clip's offset is absolute in its source, so its neighbours are not touched. A piece whose spec gives no `text` has it carved from the words in its span; the first piece keeps the old id. On a **track** clip the batch must also hold a `rebuildSequenceAlignment` for each sequence with that track, or it is refused: that rolls the sequence's words up again and rewrites the text of every composition clip that plays them.

Operations fall into three categories by what they edit:

| Category | What it edits | Edit types produced | Examples |
|----------|--------------|--------------------|---------|
| **Source operations** | Sequence tracks | `replaceTau` (track taus) | `remove-continuers-edits` |
| **Composition creators** | New composition | `addComposition` | `create-composition-edits`, `build` |
| **Composition editors** | Existing composition | `replaceTau` (composition taus) | `trim-silence`, `strikethrough-edits` |

Source operations return the rebuilds they owe with their edits. Composition editors take a resource provider (e.g., `AudioFetcher` for downloading audio) — the operation never knows about auth or transport.

**Layer-1 edit path.** A distinct case is `clean-into-descript`, which edits the **raw file** (layer 1 of [the four layers](document-format.md)), not a track cut. Its `setTrackWords` rewrites the source `MediaRef`'s `voiceover.metadata.alignment` — the shared STT word list — then rebuilds the sequence (layer 3) from the corrected words. Because layer 1 is shared, the rebuild must cover every sequence built on that source, or un-rebuilt ones go stale. It does not touch the layer-2 cuts or layer-4 comps; those re-resolve over the corrected alignment.

## CLI structure

`just descript <command>` runs `cli.sh`, which starts one script in `cli/` per command. `descript help` is the index and `descript help <cmd>` the detail of one ([CLAUDE.md](../CLAUDE.md#commands)).

`create` and `add-sequence` make a sequence the same way, through `lib/add-sequence.ts`: one track per recording, each a single clip over the whole file; an empty combined ref and transcript, filled by `rebuildSequenceAlignment` (the roll-up every later edit runs, current rule); and a passthrough composition named after the sequence. `add-sequence` takes the recordings an existing sequence's tracks play (`--from`, same order, same speakers) and none of what was done to those tracks; nothing already in the project changes. It is a dry run with the save gate unless `--apply`, and refuses a name a sequence or composition already has.

The CLI layer follows a consistent pattern: load project via `ProjectStore`, call the operation to get `Edit[]`, apply with `applyEdits()`, save via `ProjectStore`. Shared CLI helpers in `cli/shared.ts`: `resolveProjectId`, `pickProject`. Each command declares the flags it takes (`commandFlags`, `cli/flags.ts`), under its own name: the declaration must have the saving flag its row in `lib/command-table.ts` says, or it does not compile. Any other flag exits 2 before anything is read; the other way of saving, or an episode where a project goes (`cli/first-arg.ts`), is answered with the line to type. `--comp`/`--composition` and `--seq`/`--sequence` are one flag each. A command that writes in one composition refuses (exit 2, names listed) when none is named and the project has several (`compositionOrExit`).

## Directory structure

Each module's header says what it takes, gives and must not know. This is the map to the right one.

```
descript/
  cli.sh, cli/            # command router; one script per command
    commands.ts           # the command manifest `descript help` prints; what each takes and how it saves: lib/command-table.ts
    shared.ts, flags.ts, open-live.ts   # finding a project and composition, strict flags, opening a project to write
    edit-project.ts, edit-plan.ts, edit-report.ts   # descript edit: the operations, their order, what they report
    build-project.ts, plan-build.ts, edge-sources.ts   # descript build; all a build reads, then its plan (swap runs it too)
    fst-serve.ts, fst/    # the FST server (CLAUDE.md, "FST server")

  lib/
    types.ts, utils.ts, doc-helpers.ts          # types and small readers
    resolve-project.ts, load-heals.ts           # raw document → tracks, sequences, compositions, words; what reading repairs
    clock-types.ts, coordinate-clock.ts, place.ts, address.ts   # times, places and addresses
    tiling.ts, labels.ts, edge-freedom.ts       # a track's labels, read
    script.ts, script-convert.ts                # markdown ↔ segments ↔ clips
    *-edits.ts                                  # operations: ResolvedProject → Edit[]
    app-validate.ts                             # the app's own document check, ported
    audio/ text/ build/ transport/              # the four concerns above
    store/                                      # Edit types, applyEdits, ProjectStore
      apply-edits.ts, apply-context.ts, handlers/   # the table of handlers; what each is given; one file per family of edits
      make.ts, clip-text.ts, carve.ts           # the objects we write, whole; a clip's text from its words
      anchors.ts, finish.ts                     # markers, cards and layers kept on their words; what a batch ends with
      sequence-alignment.ts                     # the one write of a sequence's words and what derives from them
    lint/                                       # the rules (`descript lint`, FST's Problems panel, the save gate)
    fst/                                        # the editor's edits, undo, history and rows
    episode/                                    # an episode's sources, drafts and compositions held together (episode-sources.md)
    comp-roundtrip/                             # comp-pull, comp-push, apply (comp-roundtrip.md)
    chain/                                      # the /chain/<episode> page

  client/                 # the FST browser client (TypeScript, bundled by esbuild)
  python/                 # the tiler and labeler (labels-pipeline.md), word-boundary eval tools
  scripts/                # test tiers and budgets, audits, one-off readers
  test/                   # test suite
  reference/              # parked specs
  backups/                # .debackup snapshots (gitignored)
```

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
3. **Register in `cli/edit-project.ts`** — add to the `OPERATIONS` map; its name and place in the order go in `PIPELINE_ORDER` (`cli/edit-plan.ts`), what it reports in `cli/edit-report.ts`
4. **Respect boundaries** — if your operation needs audio download, take `AudioFetcher` not jwt/projectId. Never import transport from a concern directory. The test for whether you got this right: can you test the operation with in-memory data and no network? If not, the boundary is wrong.
5. **Don't handle markers** — `applyEdits()` does. An operation that edits a track returns the `rebuildSequenceAlignment` edits it owes.
