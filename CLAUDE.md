# Studio

Studio is this repository and the `studio` command: tools that grew out of editing a podcast. Motion Script compiles a markdown script into a rendered video. The Descript toolkit edits Descript projects from the command line. Prep cuts and patches raw footage. Capture makes scripted screen recordings, and the render box renders on EC2. [README.md](README.md) lists them.

This file is the contributor guide, for people and for coding agents (`AGENTS.md` is a link to it). Notes for one machine or one person go in `CLAUDE.local.md`, which is git-ignored.

Concrete video projects drive every feature. Don't build abstractions ahead of need. Understand why something is the way it is before deciding it's wrong — each subsystem has its own docs and conventions. These tools produce artifacts (frames, Descript projects, audio) — structural correctness isn't enough, the output has to work in its target system.

## Commands

Three CLI entry points, each self-documenting (`just <tool>` prints help), plus the render box. `studio` (`bin/studio`) runs the same Motion Script commands from inside a project, with the project left out (`studio render`, `studio still 15`; `studio help` lists them). A command takes a project as a name under `examples/` or a path to a project folder anywhere; `my-video` below stands for either.

```bash
just setup                         # npm install (both projects) + the pre-commit hooks
just setup-python                  # the Python venv (.venv) for face detection, masks, lip sync, frame use
just motion <command>              # Motion Script: the video pipeline
just prep <command>                # Prep: upstream footage preparation
just descript <command>            # Descript toolkit: Descript project editing
just box <command>                 # render on an EC2 box instead of this machine (render-box/)
just typecheck                     # tsc --noEmit (both projects)
just test                          # unit tests (see Tests)
```

`studio master <wav>`, `studio declick <in> <out>`, `studio crosstalk-gate` and `studio normalize-pair` are the audio tools: uv scripts in `audio/`. `master` finishes an episode's sound (declick, constant gain to -18 LUFS, peak limiter, MP3, loudness check); `crosstalk-gate` mutes the other speaker's bleed on two mics recorded in one room. They work on files and need no project. A new audio tool goes in `audio/<verb>.py` and gets its own `studio <verb>`, not a subcommand of `studio audio` ([audio/README.md](audio/README.md)).

### Motion Script (`just motion`)

Every command auto-runs the pipeline (sync → face-detect → compile) before executing.

```bash
just motion render my-video                          # full render
just motion render my-video --fast                   # half-res for quick iteration
just motion render my-video --range 30-40            # splice section into previous output
just motion render my-video --changed                # re-render only what changed since the last render
just motion still 15 my-video                        # single frame PNG at 15s
just motion still 15 31.5 1:50 my-video --sheet s.jpg  # several in one batch, named <script>-<sss.s>.png, tiled with their times
just motion compare 20 my-video                      # side-by-side vs reference/<script>.mp4
just motion filmstrip 0 60 my-video                  # thumbnail grid vs reference
just motion compile my-video                         # sync + compile only (no render); the person matte in the background
just motion analyse my-video                         # the analysis store's work now (person matte of every kept range), timed; --status; --depth adds the depth video
just motion preview my-video                         # Remotion Studio
just motion preview my-video --engine=native         # native player in a window: real time, scrub, `c` frame comments
just motion review my-video                          # out/<script>-review.mp4: half size, frame + timecode + script burned in
just motion explain 15 my-video                      # show active layers at timestamp
just motion cues my-video                            # deck cues: time, slide:click, words, on screen
just motion clip 900-1200 my-video                   # render a frame range (frames, not seconds) to MP4
just motion normalize my-video                       # convert dur=/pad= to anchors
just motion add-cue my-video 8:12.15 Denver "slide 5"  # anchor the word spoken then, add > [n]: slide 5, renumber
just motion migrate-clicks my-video                  # bold phrases that click a deck (old rule) → italic, only if the clicks don't move (--write saves)
just motion avsync my-video                          # render's audio offset vs the primary source at 10 points, ±2 ms verdict
just motion lipsync my-video --write                 # each recording's picture vs its voice, from the lips; --write keeps it, compiles then correct it
just motion frame-use my-video                       # lint the latest render: empty parts of the frame, holds with no change, moments to look at (+ a sheet)
just motion frame-use short.mp4 --place captions=67,12  # any video file; --place: where a box that size covers the least
just motion lint my-video                            # every check that needs no render: composition warnings, then the deck checks (+ a sheet)
just motion deck-layout my-video                     # deck content in the caption lane or hidden under a hole (from the last compile, + a sheet)
just motion grade my-video --video head --write      # a recording's white balance + levels; --write keeps it, renders apply it as a filter
just motion reconcile my-video                       # after a re-cut: carry anchors and cues onto the new transcript (dry run; --write saves)
just motion zoom-graph my-video                      # SVG graph of camera zoom
```

`lipsync` also takes a file (`just motion lipsync take.mp4 [--audio other.wav] [--bake fixed.mp4]`). It answers what `avsync` cannot: `avsync` compares a render with its source, and a recording whose picture is late against its own voice is already late in the source. The reading goes in `<video>.sync.json` beside the recording, and at render every piece of the picture starts that much later in the recording (the sound never moves); the source file is never rewritten. On a finished video, where the head moves between full frame, a picture-in-picture and a column, the crop follows the face stretch by stretch (by itself when the face moves between samples; `--follow`/`--fixed` force it), skips stretches with no face, and reports face coverage, the offset per 20 s bucket and a drift trend in ms per minute ([docs/architecture.md § Lip sync](docs/architecture.md#lip-sync)).

`frame-use` reads only rendered frames, so it works on someone else's video too. It reports stretches where little of the frame is in use (and whether the picture is changing through them), holds where nothing changes for 6 s (12 s for a full-frame head; it knows where the head is from the composition), a worst-first list of moments with a sheet of those frames, and with `--place <name>=<W>,<H>[@x,y;…]` where a caption box or picture-in-picture covers the least, as one spot and as a moving plan. It measures emptiness and stillness, not importance: read its list, then look at the frames ([docs/architecture.md § Frame use](docs/architecture.md#frame-use)).

`grade` (also takes a file) is the colour half of `prep whiten` without the re-encode: the same `lightgrade` curve, kept in `<video>.grade.json` and applied by the renderer as a filter, so it shows in preview and changes without a new file. A recording studio.yaml calls a camera (`recordings:` → `launch/head: camera`; `studio pull` writes these, a recording added by hand gets one typed) is measured and graded by compile itself; a `screen` never is; one with no kind only when it has a sidecar. On a project with more than one `VIDEO`, `--write` writes the one camera, or needs `--video <name>`. `grade=off` on a `VIDEO` line turns it off ([docs/architecture.md § Grade](docs/architecture.md#grade)).

The composition names the recordings themselves. A cut recording plays piece by piece in recording time, with its sound from one pre-cut file (`out/audio/`). One kind of proxy exists, the whole recording at 1080p with a keyframe every 6 frames and nothing baked in, made only for a recording over 1080p or with keyframes more than 10 s apart, and kept once per project (every script of a new-layout project shares it and the pre-cut sound); preview, still, filmstrip, compare, clip and `--fast` read it where it exists, the full-quality render always reads the recording, and `--range`/`--changed` read what the output they splice into was rendered from. `propsFor` in `src/commands/pipeline.ts` is the one place that decides ([docs/architecture.md § Proxies](docs/architecture.md#proxies)).

`add-cue` takes several cues at once (`--cue <time> <word> "<cue>"` repeated, or `--json '[[time, word, cue], …]'`). `avsync` checks `out/output.mp4` (`--render <file>` for a clip; a `clip-<a>-<b>.mp4` is known to start at frame a) and warns when the source file is newer than the render. `reconcile` aligns script.md's words with the new cut's transcript (`out/source-transcript.json`, or `--transcript <file>`), keeps the script's spelling where the transcript only heard a word differently, removes cut words, drops and reports the cues on anchors whose every word was cut, renumbers, and is a no-op against a transcript the script already matches; give it the old `timeline.json` as a second argument to check the script against it and get times in the report.

Validate visually: `compile` → `still` at key moments → `render` only when stills look right.

What Studio measures on a recording (faces, the person matte) lives in one analysis store per recording, shared by every script that cuts it, and is made for every kept range when the cut changes. Compile and preview never wait for the matte: a background worker makes it (one on the machine, `nice 15`; `STUDIO_ANALYSIS=off` starts none), and the native preview draws the plain picture with a `matte NN%…` note until it is made. Render, still and clip make what they draw first ([docs/architecture.md § The analysis store](docs/architecture.md#the-analysis-store)).

`render`, `still`, `clip`, `filmstrip` and `compare` draw with the native renderer (`renderer/`, Rust + Skia) by default; `--engine=remotion` (or `STUDIO_ENGINE=remotion`) uses Remotion, which `preview` is unless given `--engine=native`. Unasked, a render falls back to Remotion with a warning when its frames use a component the draw list has no ops for, or when the renderer is not built and there is no cargo to build it (with cargo, the first render builds it, preferring rustup's: Homebrew's cargo ignores `renderer/rust-toolchain.toml`). `--engine=native` fails without the binary and leaves such components out ([docs/architecture.md § Render](docs/architecture.md#render)).

Sound effects under graphics: `sfx: auto` in studio.yaml gives each graphic event (a punch-in, a cutaway, a chart, a slide change; not words on screen, a `type` block, title, lower third, stat or deck click, which need their own `sfx=auto`) a default sound from the synthesised library in `sfx/`, mixed by compile into one bus 12 dB under the voice and held 9 dB clear of the speech; `sfx=off|<name>` on any cue overrides it, `> [n]: sfx <name>` plays one at a word ([docs/sfx.md](docs/sfx.md)).

A render ends by printing its loudness (`sound     -16.2 LUFS`). Studio never changes a recording's level, so a take that skipped `studio audio` renders as quiet as it was recorded; the line becomes a warning more than 4 dB from -16 (`src/tools/loudness.ts`).

`STUDIO_TRACE=1` in front of any `just motion` command prints where its time went, stage by stage and subprocess by subprocess, and writes a flame chart ([docs/render-performance.md](docs/render-performance.md#where-a-commands-time-goes-studio_trace)).

Filmstrip is adaptive — shorter ranges get bigger thumbnails and finer time steps. Zoom in: `filmstrip 0 60` → spot problem → `filmstrip 15 25` → `filmstrip 20 22`.

### Prep (`just prep`)

```bash
just prep auto-edit raw.mp4                      # cut silence from recording
just prep patch timeline.json raw.mp4 patch.mp4  # splice re-exported segment
just prep whiten camera.mp4 out.mp4 --range 60-70  # grade + whiten teeth in one pass (preview a range, then the full file; --keep X.edits.msm = the cut only); --no-grade when the grade comes from `motion grade`
just prep lut camera.mp4 out.mp4 Coffee_Break.cube  # Camera Hub LUT after the fact, 50% (before whiten)
just prep plate --out plate.png room.mp4:5-40 room.mp4:54-58  # person-free room plate; a panorama when the camera moved
just prep headroom head.mp4 head-hr.mp4 --keep X.edits.msm      # a head the frame clips: a taller canvas, the cap drawn in (cut-out layouts; docs/headroom.md)
just prep outpaint photo.jpg --top 30% --sides 20% -n 4         # a photo card's photo extended by Gemini: candidates, masks, a sheet
just prep fill shot.mp4 plate.png out.mp4 --poly "…"           # remove a mic/stand: registers the shot into the plate; --debug first
just motion face-jumps <example>   # jump cuts in the source (face moves, or the expression snaps in one frame in a pause) + whether a change hides each
```

### Descript toolkit (`just descript`)

```bash
just descript build <project> --draft <path>          # composition from draft
just descript edit silence <project> <composition>    # trim/speed silence
just descript edit remove-continuers <project>        # remove backchannels
just descript edit-comp <project> --comp <name> edits.json [--apply]   # clip edits from JSON, each clip by its id; dry run + save gate first
just descript clone <project>                         # copy project
just descript backup <project>                        # create .debackup
just descript list                                    # list recent projects
```

## Pipeline rule

Edits happen in Descript, never on a video file. Studio reads the cut as keep ranges (`studio pull`, then followed on each compile) and plays the recording through them; it never writes the cut.
Fixes to a recording (`studio audio`, `prep whiten`, `prep headroom`) are repeatable and recorded in the take record; the grade is applied at render, not baked in. Rationale: [docs/design-principles.md](docs/design-principles.md#upstream-of-the-script-the-layers).

## Motion Script

```
script.md + transcript.json → [compile] → timeline.json → [materialize] → deck videos → [plan] → composition.json → [render] → output.mp4
```

How a video is built now (the deck as the frame; drawn things in the slides, the camera in the script): [docs/building-a-video.md](docs/building-a-video.md).

Thin compiler, smart planner, dumb renderer. Each stage owns its own complexity. Start with [docs/README.md](docs/README.md) for an overview, then read the design docs before refactoring across stage boundaries:

- [MSM Spec](docs/msm-spec.md) — the markup format
- [Architecture](docs/architecture.md) — pipeline design, renderer structure
- [Design Principles](docs/design-principles.md) — **read before refactoring type boundaries or pipeline contracts**
- [Composition Model](docs/composition-model-v2.md) — composition format and planner internals

## Descript toolkit

API client for backup/restore/edit via CRDT commits, and a browser editor for reviewing cuts (FST, the folded source timeline). Lives in `descript/`. See `descript/CLAUDE.md` for descript-specific guidance.

## Render box

`just box render <project> --4k` runs the whole `motion render` on a 96-core EC2 box (Pulumi stack in `render-box/`, its own package like `descript/`) and copies back `<project>/out/<name>-4k.mp4`; the laptop only uploads what changed. `just box up` first, `just box status` / `down`. Use it when a 4K or long render would pin the laptop. How it works, what it costs, and why each Remotion setting on the box is what it is: [render-box/README.md](render-box/README.md).

## Keys and themes

- **Keys.** One loader (`src/env.ts`, and `descript/lib/env.ts` with the same rules) reads, first found wins: the environment, then `$STUDIO_ENV_FILE` or `~/.config/studio/.env`, then `<project>/.env`. [.env.example](.env.example) lists every key and what stops working without it. All are optional; never read a key from anywhere else, and never commit one.
- **Themes.** Studio ships one neutral theme, `default`. A project's `brand:` resolves to a theme folder in this order: the project's own (`theme_dir:` in `studio.yaml`, else `<project>/theme/`), then `$STUDIO_THEMES_DIR/<brand>/`, then the built-in `deck/themes/<brand>`, then `default`. Brand assets, shared clips and render presets follow the same order. A brand's theme does not go in this repo: [docs/themes.md](docs/themes.md).
- **Optional tools.** `scripts/lightgrade` (the grade) and `scripts/auphonic-enhance` (speech clean-up, needs `AUPHONIC_API_KEY`) are uv scripts; a command that needs one says so and carries on without it. The Python side (face detection, masks, lip sync, frame use) is a venv made by `just setup-python`.

## Tests

| Tier | Command | Needs |
|------|---------|-------|
| Unit | `just test` (`npx vitest run`, then the audio and episode-format tiers) | Nothing but `npm install`. No keys, no media. This is the one that must pass on a clean checkout. |
| Audio tools | `just test-audio` (pytest through uv, ~10 s; `just test` runs it after the unit tests) | uv, which fetches numpy, scipy and soundfile on first use, and ffmpeg. Without uv it is skipped with a line saying so; the tests that encode skip without ffmpeg. The fixture is in git. |
| Episode format | `just test-episode-format` (pytest through uv, ~10 s; `just test` runs it last) | uv, which fetches lark on first use. Without uv it is skipped with a line saying so. The grammar and `episode-format/conformance/` are the draft format's specification; the Descript unit tier holds the TypeScript draft parser to the same fixtures. |
| Deck capture | `just test-deck` | A browser (Playwright's Chrome) and ~30 s. Builds and captures `fixtures/deck-capture`, a synthetic deck: no DVC media. `--update` rewrites its reference frames. |
| Examples | `just test-examples` | The examples' footage from DVC (`just motion data-pull <example>`). Compiles every script under `examples/` and `fixtures/` and fails if a committed `lock/<script>.composition.json` moved. A script whose footage is not on the machine is skipped by name. `--update` keeps the new locks. |
| Native renderer | `cd renderer && cargo test` (a pre-commit hook for commits that touch `renderer/`) | The pinned Rust toolchain ([renderer/README.md](renderer/README.md)). Skipped, with a line saying so, without it. |
| Native range renders | `scripts/native-range-test.sh <project> --edit '<sed>' [--mixed]` | A real project with its footage, the native renderer built, minutes. Renders a copy of the project in full, edits it, splices with `--changed` and `--range`, and holds the splices to a fresh full render frame by frame. On demand. |
| Descript unit | `cd descript && npx vitest run` | Nothing; the fixtures are in git. `RUN_EVALS=1` and `RUN_HEAVY=1` add the LLM and slow tiers (keys, DVC media); `npm run test:exact` runs the undo and share-path exactness proofs on whole episodes, left out of the default run for time (run it after touching the edit engine, undo or the silence builders). |
| FST browser, offline | `just test-fst` | A browser. No Descript calls: each worker serves a saved fixture. |
| FST browser, live | `just test-fst-live` | A Descript login and `DESCRIPT_FIXTURE_PROJECT`, a project of your own that the suite may edit. On demand only. |

A test that needs a key, media or a tool that is not there skips with the reason; it does not fail.

## Issue tracking

GitHub Issues on this repo. Read an issue and its comments before acting on it, and reference it in the commit that closes it.

## Before you ship

Run `just test` and the pre-commit hooks (`just typecheck`, lint, format; `just setup` installs them). After touching the deck capture (`src/deck/`, `deck/addon/`) or upgrading Slidev, Vue or Playwright, run `just test-deck`. After a change to compile or plan, run `just test-examples`: it compiles every example and fixture and fails if a committed `lock/<script>.composition.json` moved (`--update` keeps the new ones). After a change to a Descript lint rule (`descript/lib/lint/`), the editor server (`descript/cli/fst-serve.ts`, `descript/lib/fst/`) or the client (`descript/client/`), the editor's browser specs are part of the gate beside `cd descript && npx vitest run`: `cd descript && env -u NODE_OPTIONS npx playwright test fst-edit-ui.spec.ts fst-server-api.spec.ts fst-offline-hooks.spec.ts` (offline, a few minutes; `just test-fst` runs these and the audio suite). Close the GitHub issues the change settles. Leave context for the next session.
