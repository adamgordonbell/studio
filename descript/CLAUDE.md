# Descript

Programmatic editing of Descript projects via CRDT API. All edits are live.

Descript is the **edit layer** of the video pipeline: every cut lives here, never on an exported file, and export is a CLI action rather than something rebuilt downstream. Rule and layers: [../docs/design-principles.md](../docs/design-principles.md#upstream-of-the-script-the-layers).

## Commands

`descript help` is the command index (`cli/commands.ts` is the truth; what a command takes, how it saves, its exit codes and what it may advise next are its row in `lib/command-table.ts`, which its flags must agree with to compile; `descript help <cmd>` prints the row and the docstring, and `test/cli-surface.test.ts` keeps index and `cli.sh` dispatch in lockstep). Don't maintain a list here. The essentials:

```bash
just descript help [<cmd>]                                  # every command, grouped; detail for one
just descript info <project>                                # orient: media, tracks, compositions
just descript build <project> --draft <path> [--scene <camera>]   # composition from a draft (live edit)
just descript pin <draft.md> <line-no|fragment> <time|take<N>|--clear> [--project <p> --speakers …]   # set one line's {@t} take anchor (--takes lists them); edits only the draft
just descript pins <episode> [--dry-run]                    # a {@t} naming the last take on each draft line said again at once (retakes); edits only the drafts
just descript swap <project> <comp> --draft <draft.md> <line-no|fragment> --speakers … [--apply]   # re-match one line, replace just its clips in an existing comp; DRY RUN + gate
just descript edit <op> <project> [...]                     # live ops: silence, remove-continuers, remove-fillers, redact-bleeds, apply-strikes (apply-effects = legacy; clear-effects takes every effect off the tracks, for export-wav); an op on a composition needs --comp <name> where there are several
just descript tidy <episode> --comp <name> --judge page.md   # the clean-up pass: ums, then likes, long pauses and run-together cuts as judged on the page (--marks); one edit, dry until --apply (docs/tidy.md)
just descript problems list --rule filler --mutes --comp <name>   # a light filler pass: um/uh as one mute to paste, like/right to choose by id (docs/filler-removal.md)
just descript lint <project> [--comp <name>] [--fix]        # report on the whole project, or one composition; --fix needs --comp where there are several (but for a --rule that repairs the document or the sequence)
just descript edit-comp <project> --comp <name> <edits.json> [--apply]       # clip edits, each clip by its id (trim/remove/merge/cut/set/move/pause); DRY RUN + save gate by default; --list shows the ids
just descript open [--json]                                                # what the editor server has loaded: project id, compositions, head, unsaved edits, pages. Run it first: every line below that says --project takes that id
just descript plays --comp <name> (--from <t> --to <t> | --quote "<words>") [--project <id>]  # what plays there: clip ids, times as heard, words; read-only, from the open editor server
just descript level --from <seq> --to <seq> [--speaker <n>] [--comp <name>] [--project <id>]   # each speaker's track as edited and as recorded, with its mutes and words: is a bleed gone; read-only, from the open editor server
just descript goto --comp <name> (--at <comp time> | --seq <seq time>) [--project <id>]   # move the editor window already open there; as a link: http://<editor>/goto?comp=<name>&t=<seconds>
just descript patch-word <project> --comp <name> --at <comp time> --donor <s0>-<s1> [--word w] [--apply]   # mute one word (picture keeps playing) + donor take on its own audio layer; DRY RUN + gate
just descript add-narration <project> --comp <name> [--voice <name|id>] [--limit N] [--dry-run]   # voice text-only narration with Descript's AI speaker (server-side overdub jobs → native, regenerable clips); reuses earlier generations of the same text
just descript beds <project> --comp <name> <plan.json> [--apply]   # music beds: WAVs as pinned audio layers (fades, volume keyframes, loop repeats), optional gap at a word; DRY RUN + gate (docs/music-beds.md)
just descript music add <project> --comp <name> <score.json> [--replace] [--apply] [--json]   # build beds from bars and words: which bars of which takes, the bar each line starts on, levels beside the voice; `descript help music` has the format
just descript music list|move|length|level|remove|space|copy|run <project> --comp <name> [flags] [--apply] [--json]   # the beds that are there: look, adjust, close or open space, copy to another composition; `run ops.json` = a list as one undo; DRY RUN + gate (docs/music-beds.md)
just descript check|sync|pull|apply [<episode>]              # an episode's files against its project: do they agree; transcript follows sequence; draft follows composition; composition follows draft (apply: DRY RUN unless --apply). What a source is, narration, and "in step": docs/episode-sources.md
just descript settle [<episode>] [--dry-run] [--no-push]      # after a batch of edits: sync, pull, check, write finish.json, commit the episode's own files, push; stops before the commit where check does not pass (docs/episode-sources.md)
just descript seams <project> [--comp <name>] [--json] [--video export.mp4]   # read-only: where kept pieces meet
just descript export <project> --comp <name> [--audio] [--res 1080p] [--out f] [--dry-run]  # Descript renders it (official API publish, private) → mp4/m4a
just descript set-video <project> --from <file.mp4> [--scene <camera>]        # audio→video project; --off strips
just descript create "<name>" [--speakers a,b] <file>...  ·  just descript add-media <project> "<sequence>" [--speakers a] <file>...   # upload, transcribe, one sequence + composition over the files (live)
just descript create "<name>" --from <source project> [--speakers a,b] "<recording>"...   # the same (add-media too) from recordings of ANOTHER project, by name: sound copied by Descript, words, speaker and loudness from its document; no upload, no transcription; the source is only read
just descript clone <project>    ·    just descript backup <project>          # work on a copy; offline snapshot
```

`<project>` is a full id/URL, or (6+ chars) an id prefix or a name fragment — `resolveProjectId` in `cli/shared.ts` looks it up with one read-only list call and refuses ambiguity by listing the candidates. A composition name matches exactly, then ignoring case, then as the only name containing it; a miss or an ambiguity exits 2 and lists the names (`compositionOrExit`). `--scene` (build, set-video) names the camera track whose picture the cards show; without it every path takes the same `pickVideoScene` default (the first scene carrying video).

**Saving.** Dry run is opt-in: most commands save unless given `--dry-run`. The ones listed above with `[--apply]` are the other way round, and so is `edit adopt-rollup`, which has no undo. Flags are strict, so a mistyped `--dry-run` stops the command instead of saving: an unknown flag exits 2 with the nearest name. `--comp`/`--composition` and `--seq`/`--sequence` are the same flag on every command. A command that writes in one composition refuses when none is named and the project has several; that includes `lint --fix`, `edit merge-contiguous` and `edit redact-bleeds`.

**The receipt.** A command that saves an edit ends by printing one (`lib/receipt.ts`): Descript's revision before and after, the run id, what is heard differently (each clip by its id), what is owed to the episode's files, and the command that undoes it. What it says changed is read off the edits the command applied (`lib/fst/did.ts`), not off a comparison of two loads, so somebody else's edit is never in it; the times in a receipt of several steps are those of each step. `--json` prints it as one value on stdout and the rest on stderr: times are seconds, `applied: false` is a plan (a dry run, a refused save, `problems fix --list`), `notDone` is what was asked for and not done, `noUndo` is why no undo is named. A write always has `undo` or `noUndo`. An edit whose steps a History row cannot all hold (`apply`, `comp-push`, `markers --from`) is recorded only when undoing it, tried in memory, gives everything back.

Through the editor (`edge`, `mute`, `cut`, `spread`, `problems resolve|fix`, `revert --open`) it also has the Problems rows: those asked for as fixed or not fixed, and the new ones. Each of these needs `--project <id>` and (but for `revert`) `--comp <name>`: the editor has one project loaded, somebody at its page can load another at any time, and the server refuses a request that names another than it has. The reads (`plays`, `level`, `goto`, `problems list|next|show|review`, `problems fix --list`) are held to it when given it, and otherwise say first which project they read. The rule is in `lib/command-table.ts` (`NamesProject`). `--if-head <revision>` (a receipt's `head.after`, or the start of it) goes with these and with `revert`: the first write is made only on that revision, each later one only on what the one before it left. Commands that do not take it refuse it. `fix-run` prints its own table, with each run's id.

**Triage.** `descript problems list --tier fix --comp <name>` is the panel's own default list: start there. `--tier check` is for reading, `info` is not a problem; without the flag `list` gives all of them. An ignore is not in History: `problems resolve <id> --unignore --comp <name> --project <id>` takes it back. `descript revert <project id>` lists the runs without a login.

**Exit codes** (`cli/exit.ts`; end a command with `runMain`, refuse with `Refused`):

| code | |
|---|---|
| 0 | done, or nothing to do; a dry run (the plan lists what would not be done); a save past a failed check that was asked for (`--force…`) |
| 1 | refused, nothing written; a dry run whose save would be refused; `lint`, `validate`, `check` found an error |
| 2 | the command line could not be read (a name that matches nothing too), or something failed |
| 3 | partly: some of it was done, or nobody can say; the output says which |
| 4 | the return gate stopped it |

`build` places lines without an LLM; `--llm-match` turns on the paid tier for lines that paraphrase the tape ([docs/match-pipeline.md](docs/match-pipeline.md)).

`export` is the one command on Descript's **official** API (`https://descriptapi.com/v1`, `lib/transport/public-api.ts`, auth = `DESCRIPT_API_TOKEN` from the environment or the env files (`lib/env.ts`), a Drive-scoped token from Settings → API tokens) — separate from the stytch JWT the rest of `lib/transport` scrapes; the two never mix. It is a *publish* job: Descript renders the composition server-side, makes a **private** share page (always private; no flag), and hands back a time-limited signed download that the command streams to `<comp>.mp4`/`.m4a` (via `.partial`, never overwriting). Publish is a snapshot of the composition now, so run it after the last edit; republishing the same comp reuses its share URL. `--dry-run` shows the exact request without calling the API. Afterwards `seams … --video <out>` is the staleness check.

Hand edits to a cut (an editor's list: "drop clips 21–23, start 24 at 33:29.2, merge 130, swap clip 7 for the other take") go through `edit-comp`, never a scratch script: it writes the ops as JSON, each clip named by its id (`--list` prints them; a number too short to be an id is refused without `--by-index`) and times as seconds or `m:ss.ss`, applies them through the FST primitives (`lib/fst/edits.ts`) + `applyEdits`, and prints the plan and the save gate before anything is saved — `--apply` is the only path that writes. `pause` puts silence where two clips meet, in the composition only ([docs/edits-and-undo.md](docs/edits-and-undo.md#a-pause-in-a-composition)). Spec and rationale: `lib/comp-edits.ts`. (Scratch scripts that edited a composition directly once carved an extended clip's text from its OLD span and bricked three projects; the gate now refuses new tau-text-drift, and `edit-comp` shows the gate's verdict in the dry run.) With `--apply` it goes through the editor server when that has the project open, as one write, and otherwise straight to Descript (`docs/editor-sync.md`, "A command beside an open page").

A misspoken word is fixed in the project, not on the export (the pipeline rule): `patch-word` mutes the word's span — the app's blocked tau, so the picture keeps playing — and lays a donor take of the word (another moment of the same recording, `--donor` in source seconds) as an audio-only pinned layer at that point, the way the app's "add as layer" does. Both structures are copied from app-made projects; which ones, and the fields, are in `lib/patch-word-edits.ts` / `lib/types.ts` (PinScene, PinComponent) and [docs/document-format.md → Pins](docs/document-format.md#pins-layers). Never patch the audio of an exported file instead.

`create` and `add-media` have two ways to get a recording into a project with its words (`uploads` and `copies` in `cli/create-project.ts`), and one way on from there: `addArrivedRecordings` (`lib/arrived-recording.ts`), a pure function of the document and the recordings that arrived. A new way in makes `ArrivedRecording`s; it does not branch in what follows.

Transcript cleaning (fillers, retakes, paragraphs) is external: `dump --sequence` → clean the markdown outside → `replace-sequence-transcript`. See [docs/clean-into-descript.md](docs/clean-into-descript.md); the retake-removal spec lives in `reference/remove-retakes/`.

Per-track labeling (`~/.cache/studio/descript/labels/<projectId>/<slug>.<rec>-<words>.labels.json`, shared by every checkout — keyed by the recording and its own words, so no mute, trim or move on a track makes them old; resolved only through `trackLabelFile` in `lib/labels.ts`, and used to decide only through `currentLabels`, which says when they are missing or made from older words, and gives them as the recording has them (`recorded`) or as the track plays them (`edited`) — one folder per project, from `python/tile.py` via `ensureLabels`) carries word anchors + silences; what it can and cannot be trusted for: [docs/word-boundary-tiling.md](docs/word-boundary-tiling.md); how it is made: [docs/labels-pipeline.md](docs/labels-pipeline.md); format (tile fields vs sidecar diagnostics like `sttOk`/`imprint`) in [docs/labels-format.md](docs/labels-format.md). The optional `--segments` pass adds coarse thought-group `logicalSegments` (an LLM step, `segment_fill.py`, consumed by nothing yet); see [docs/logical-segments.md](docs/logical-segments.md).

## Architecture

Four concern areas with lint-enforced boundaries: `lib/audio/`, `lib/text/`, `lib/build/`, `lib/transport/`, over a foundation at `lib/` root. Operations take `ResolvedProject`, never touch auth or transport. See [docs/architecture.md](docs/architecture.md) for the full picture.

### FST web client (`client/`)

The FST editor UI is a real TypeScript project in `client/`, split into feature modules behind one command table (`registry.ts`): `main.ts` is boot + registration + the SSE sync plane + `loadDoc`/`loadSegs`; the UI features are `widgets/{problems,preview-ab,transport,source-lane,fold,marquee,edge-pick,cut-menu,sections,lane-resize,music}.ts` (`music` is Music mode, which stands in for `fold` and `source-lane` while it is on: `docs/music-beds.md`); edit dispatch is `edits-controller.ts`; and the foundation is `store`/`derive`/`peaks`/`preview-*`/`util` (`util.ts` = pure DOM-free formatters). A draw computes a frame, then paints it: `fold-frame` and `source-frame` are pure functions from the store's state to everything on the lane, `fold-paint` and `source-paint` read only the frame, and a pointer handler asks the last frame what is under it (`foldHitAt`, `sourceHitAt`), then switches over the target's kinds. Something new to press is a new kind, and lint names each switch that misses it. What a lane draws, hits and drags is worked out in modules without a page, tested in node (`test/client-*.test.ts`): `lib/fst/layout.ts` (the fold's geometry), `trim-drag`, `space-drag`, `music-frame`, `music-schedule`, `marquee-drag`, `transport-tick` (what one frame of playback changes), `marker-lane`, `lane-geometry`, `tile-math`, `aud-policy`, `keymap`, `click-guard`, `edit-effects`; put a new rule there, not in a handler. Widgets never import each other — cross-feature calls go through commands (`exec("problems.next")`) or shared store slices; repaints stay explicit via the `drawSrc` Ctx handle (plus fold's own `scheduleDraw`). It's bundled by esbuild and served by `cli/fst-serve.ts` at `/app.js` (rebuilt in-memory per request — editing `client/` needs no server restart; a restart drops the in-memory head). It renders locally from shared `lib/` off `GET /doc` + SSE `/events` pokes, and applies edits optimistically with a hash-confirm tripwire (`lib/hash-doc.ts` — determinism of `applyEdits` is load-bearing; never mint random IDs in the apply path). **Boot and the doc cache:** a tab's first paint waits on `/doc` (on a real episode ~15 MB of JSON, ~2 MB gzipped: ~0.2 s on the wire; the server's stringify + gzip, ~0.8 s, is paid once per head — `lib/fst/reply-cache.ts` keeps the gzipped body until the head moves), parse (~0.14 s), `resolveProject` (~0.27 s) and the derive + draw (~0.15 s); `/lint` fills the problems list after it (its rows are memoised the same way, keyed by head, lint run, query and the ignore/action-log/label/mark files they read: ~0.4 s once per change, a few ms after; the browser never caches either; a relint after an edit reruns only the rules — and compositions — whose declared inputs changed, and a full relint checks it at idle: [docs/edit-latency.md](docs/edit-latency.md)). So the browser keeps the last doc per project in IndexedDB (`client/doc-cache.ts`; not the Cache API — the editor runs on a plain-HTTP host, not a secure context): `loadDoc` sends the cached copy's hash as `/doc?have=<hash>`, and the server leaves the doc out only when that is its head's hash, so a hit is byte-for-byte the head and a stale copy is never shown. A downloaded doc is written back at idle time (latest version per project, 3 projects max). The page shell doesn't wait on the Descript project list either (it refreshes behind the reply). Measure a boot with `npx tsx scripts/fst-boot-timing.ts <url> [--second-tab] [--bundle client/dist/app.js]` (headless, GETs only, reads the client's `fst:*` performance marks). State lives in typed store slices (`client/store.ts`, CompTime/SeqTime brands at write sites). The whole client — main.ts included — typechecks under one strict program (`client/tsconfig.check.json`). `cli/fst-html.ts` is just the page chrome. The source lane can paint a **spectrogram** instead of a waveform on one track at a time (`g` cycles it): a new tile kind riding the same grid/zoom/LRU as peaks, served as quantised-dB cells by `/spectro` so the palette stays client-side and recolours from cache — see [docs/spectro-lane.md](docs/spectro-lane.md). Gates: `npm run check:client`, `npm run build:client`, `just test-fst` (the browser suites, OFFLINE: `fst-serve --offline` on the saved fixture, one server per worker, reset before each test, no Descript calls); `just test-fst-live` is the on-demand Descript smoke. Offline mode, `--state-dir` and the `/test/*` hooks: [docs/fst-offline-plan.md](docs/fst-offline-plan.md). Playback is client-side: the comp transport plays the local doc through Web Audio from raw file audio (`client/reality-*.ts`), and the server's `/audio` is the fallback and the test oracle (`test/reality-schedule.test.ts`, `test/fst-reality-audio.spec.ts`).

### FST server (`cli/fst/`)

`cli/fst-serve.ts` is the command line only. `cli/fst/server.ts` runs the process, `app.ts` puts the pieces together, and each piece's header says what it takes, gives, owns and must not know. All changes to the open document go through `write-pipeline.ts`: it alone moves the head. What an edit does is pure, in `lib/fst/write-plan.ts` and `write-record.ts`. Test a route in node with `test/fst-app.ts`, not in Playwright.

### The check before every FST save

Before a save goes to Descript, a worker thread runs the save gate (`lib/save-gate.ts`) on it (`cli/fst-save-check.ts`; what follows from it is `cli/fst/saver.ts` and `cli/fst/write-pipeline.ts`). The reply to an edit never waits for it. Edits that queue up are checked and saved as one commit. A problem the project did not have when it was loaded: nothing is sent, the edit and any after it are undone, the hint names the clip, and the log has `[save-refused]` with the reasons and what changed. If the worker fails twice running, the unsaved edits are undone and editing is frozen until it works again (tried every 30 s and on each edit); an unchecked document is never sent.

### Applying server code changes (idle auto-restart / `POST /restart`)

**The FST server does NOT restart itself the moment you save.** When it runs as a background
service (README → "Running fst-serve as a background service") it is supervised and runs
plain `tsx`, deliberately **not** `tsx watch` — auto-restart-on-save meant anyone editing the code
interrupted whoever was using the app, once killing an in-flight `/edit/spread` mid-POST.

So, editing while someone may be using FST:

- `client/**` — **no restart needed.** The bundle is rebuilt in-memory per request; the user just reloads
  the tab. (A restart drops the in-memory head, so avoid one.)
- `cli/**`, `lib/**` — the running server keeps serving the OLD code and flags itself stale: a
  banner in the page, a warning in the server log, and `"stale"` in
  `GET /status`. **The stale code then applies itself at the next quiet moment**: after
  3 min with no FST activity — requests, or the tab's throttled interaction ping (`POST /activity`,
  fired while a human is actually mousing/typing/listening) — or after ~30 s if no tabs hold an SSE
  connection at all. Never under an in-flight write; the supervisor respawns it; reconnecting
  tabs see the new `serverSession` and reload themselves. So: **save and walk away is enough.**

```bash
curl -s http://127.0.0.1:8772/status            # is the running server stale? (read-only)
curl -s -X POST http://127.0.0.1:8772/restart   # apply NOW: drain, then exit for the supervisor to restart
```

`POST /restart` (also the banner's button) is for "I need it now": it defers until `inflightWrites`
is 0, so it can never kill an edit, then exits. `GET /status` carries `pid`, `serverSession`,
`inflightWrites`, `stale`, plus the idle inputs — `lastActivityAt`/`idleMs`, `sseClients`, and
`recentActivity` (ring buffer of what counted; first thing to read when a restart "never fires" —
a phantom poller resets the clock invisibly otherwise). `/edit-state` and `/status` don't count.

**Don't force a restart out from under a live session** (`POST /restart` while someone is mid-edit
elsewhere) — the idle path exists precisely so you don't have to pick the moment.

## Orient first

- To understand a project's shape, run `descript info <project>` before hand-deriving it.
- Before adding a command or renderer, `grep cli/`/`lib/` for an existing one — dump was duplicated twice.

## Testing against projects (rule)

- **Never run `edit` ops against a real project.** All edits are live. To test, `descript clone <project>` and work on the clone.
- **For a from-scratch feature** (one that acts on freshly-transcribed state — e.g. `spread-crosstalk` acting on un-spread crosstalk), a clone won't simulate it: the clone inherits the real project's post-work state. Instead **`descript create` a throwaway project from the source audio** and run the pipeline on it. See [docs/spread-crosstalk-test.md](docs/spread-crosstalk-test.md) for the canonical fresh-project test recipe.
- **Treat `.debackup` files as inspection-only, never a trusted stand-in for live state.** A backup can be stale/partial and carries artifacts of how it was made (e.g. a full-sequence composition stored as a single passthrough tau, which the crosstalk lint's `isCutComp` guard skips — this misled a first analysis pass). Confirm findings against a live (cloned or freshly-created) project.

- **Investigate the live project read-only** (`validate`, `lint`), not a backup. Try an uncertain fix on a clone, have the owner check it, then apply to the real project and delete the clone.
- **Live `edit`: one op per save**, each compared with its own standalone dry run; a gap means stop. Undo = `descript revert <project>`: it lists the recorded runs, and `--run <id> --apply` takes one back and leaves later work in place (`--since <id>`: that run and every later one). While the editor has the project loaded, `descript revert --project <id> --open --run <id> --apply` does it there, so its page follows. The `descript/backups/<ts>_<project>_pre-save.debackup` written before a save through the store is the fallback, for an edit `revert` can't take back.

## Tests

| When | Run |
|---|---|
| Each change, while working | `npm run test:changed` — the default-tier tests the branch's changes reach (`-- HEAD`: uncommitted only; `-- <ref> --list`: name them). Add `RUN_EXACT=1` after touching the edit engine, undo, the silence builders or the rebuild. |
| Once per batch, before it goes to main | all three: `npm test`, `npm run test:exact`, `just test-fst` (browser); and `npm run lint:strict`: the commit hook lints only the staged files, and a type-aware rule can break in a file the commit left alone |
| After touching the edit engine, the share path or resolve reuse | also `npm run test:heavy` |

- `test:changed` follows imports, so it cannot see everything (a fixture, a JSON file: it says so). It never replaces the full run.
- The random walks (`npm run test:fuzz`) are exploratory and are no gate: run them after touching build, apply, pull, sync or the roll-up, with `FUZZ_SEEDS` and `FUZZ_STEPS` for more of them.
- What each tier holds is in `scripts/test-tiers.ts`. The exactness and roundtrip tests (`test:exact`) and the save gate's guard the document: don't loosen them to save time.
- Some default-tier files run on a slice of the ui-edit episode and on all of it under `RUN_EXACT` (`SLICED_TESTS` in `scripts/test-tiers.ts`, `test/ui-edit-slice.ts`). A new test that needs no whole episode goes there (`tierEdit()`). `describe.each(EPISODES)` runs every case on the slice and only the ones length matters to on the whole episode (`on.sliceOnly` for the rest).
- A fixture several tests use is loaded once (`backup()` / `uiEdit()` in `test/exact-fixtures.ts`), never in each test, and never changed: `structuredClone` first.
- In the default and the exactness tier test files share a worker's modules, but a file that mocks a module or patches a global runs alone. `vitest.config.ts` tells them apart by reading them; a file that leaves a global changed fails and says so.
- To know what is slow, read the history before measuring: `npm run test:slow` (every run adds to `.test-times/`).
- **Time budget:** a default-tier test file gets 5 s and one test 3 s; an exactness file 50 s and a test 25 s, as timed in a whole-tier run (`npm run test:budget`, `-- exact`; the commit hook checks the staged ones against their recorded times). A file over it needs a line in `scripts/slow-tests.ts`: why, and what would make it cheap.
- **Kept passes:** `npm run test:cached` (`-- exact`, `-- browser`; `test:changed -- --cached`) leaves out each test file that already passed on the same inputs in any worktree: its own code and all it imports, the fixtures it or its helpers name, the runner's options for it, the packages it uses, the tier. Use it for the once-per-batch runs and after a merge or rebase.
  - Before it runs it says what changed and what that costs. A line starting `!!` names an input of nearly every test: if that change was not meant, undo it and run again. `-- --why <test file>` answers for one file. The commit hook prints such a line for a staged file.
  - A comment in the config, a file moved in or out of a tier, a worker count, a script or an unused package in `package.json`, and what only `import type` names leave the passes good.
  - Never kept: a failure, and a test whose inputs cannot be known (`-- --list` names each, with the reason and its seconds; `scripts/test-inputs.ts` decides). A pass does not depend on the files that ran before it, because a file that leaves something behind fails.
  - A test that reads our source, loads a command's file or starts a command does it through `test/our-files.ts`, with the globs written out: they count as its inputs. Done any other way it runs every time, and `test:budget` fails it until `scripts/slow-tests.ts` says why.
  - `-- --no-cache` runs everything. To forget the passes, delete `$(git rev-parse --git-common-dir)/test-results/`.
- Don't edit `lib/` or `cli/` during a browser run: the servers restart themselves when their code changes.
- Each browser-test worker takes a free port. `FST_TEST_BASE_PORT=<n>` pins them instead: worker i gets n + i.
- `git log` here starts at the public cut. The history before it, which most "why is it like this" questions need, is in the private archive ([HISTORY.md](../HISTORY.md)).

### Writing a test

Take the first of these that can hold the guarantee:

1. No test: a type, or a record every member of a union must have an entry in, so the compiler refuses the mistake; or, for "this must not be written here", a lint rule (`eslint-rules.ts`).
2. A pure function on a small built fixture (`test/edit-table-fixtures.ts`): milliseconds a case. If the logic sits inside a command or a handler, move it out into a function first.
3. The slice of a real episode (`tierEdit()`, `test/ui-edit-slice.ts`).
4. A whole episode: only in the exactness tier, one case for each thing an episode has and the slice has not.
5. A whole command, or a browser: only to show that the parts are wired together, one test per distinct wiring. Never one import of a command's file per case: the cases go to the function it calls, as rows of data.

## Key rules

- Operations return `Edit[]` — all mutations flow through `applyEdits()` and `ProjectStore`
- A command that writes opens the project with `openLive` (`cli/open-live.ts`): it finds everything typed on the command line in the project, and only then asks the return gate, which can save a reset. Lint refuses both a gate asked any other way and a name looked up after it
- Markers and cards keep their place through any edit: `applyEdits()` saves every anchor in source time before the batch and re-places it after (`saveSourceAnchors`, `reanchorSourceAnchors`). Operations don't do it themselves
- The save gate (`lib/save-gate.ts`) refuses what an edit newly breaks: structure errors, the gate's lint rules (`lib/lint/index.ts`), and the app's own document check, ported in `lib/app-validate.ts`. Every save asks it: `ProjectStore.save` and the FST editor's. `descript validate` runs the same checks on a whole project. A document the app finds invalid still opens and plays, but every edit in it is silently dropped ([docs/document-format.md → What the app checks](docs/document-format.md#what-the-app-checks))
- The document is four layers — raw file (source alignment, *the edit target*, shared across sequences) → track (`SequenceScene` cut timeline) → sequence (combined `Transcript`) → composition. Canonical reference: [docs/document-format.md → "The four layers"](docs/document-format.md).
- Composition taus reference the **combined sequence mediaRefId**, except when duplicate-audio tracks are detected (same recording, different cameras) — then per-track ref is used for clean single-speaker resolution (the one exception to the composition-ref rule; see the canonical section)
- Audio operations take `AudioFetcher` callback, not jwt/projectId
- Concern directories cannot import across boundaries (audio ↔ text, anything → transport)
- `combinedRef.voiceover.metadata.alignmentSource` must be Descript's native schema — contiguous `{offset, duration, sceneId, tauId}` intervals (built by `lib/store/alignment-source.ts`). It is NOT advisory: "Shorten word gaps" passes its ids straight to track lookup, and a wrong-schema entry crashes the whole editor when the comp carries `features.shorten_word_gaps` (Descript writes that flag on apply). Lint rule `seq-alignment-source-schema` guards this, and the save gate refuses a save that breaks it ([docs/validity-and-drift.md](docs/validity-and-drift.md)).
