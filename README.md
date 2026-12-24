# Studio

Tools that grew out of editing the [CoRecursive](https://corecursive.com) podcast. Some edit audio in Descript; some now make videos.

| Tool | What it does | Run it | Read |
|------|--------------|--------|------|
| **Descript toolkit** | Edits [Descript](https://www.descript.com/) projects from the command line: builds a composition from a markdown draft, removes silences, fillers and backchannels, applies clip edits from JSON, adds music beds, exports. Includes a browser editor for reviewing cuts (FST, the folded source timeline). | `just descript` | [descript/README.md](descript/README.md) |
| **Motion Script** | Compiles a markdown script, the takes it was spoken on, and a [Slidev](https://sli.dev/) deck into a video, drawn by Studio's own renderer (Rust + [Skia](https://skia.org/)) or by [Remotion](https://www.remotion.dev/). | `studio` in a project, or `just motion` | [docs/README.md](docs/README.md) |
| **Prep** | Fixes raw footage before it is cut: patching, headroom for a clipped head, room plates, photo outpainting. | `just prep` | [prep/README.md](prep/README.md) |
| **Audio** | An episode's sound at both ends of the edit: a crosstalk gate for two mics in one room, a declicker, and one command that takes an exported WAV to the MP3 that gets published (declick, constant gain to −18 LUFS, peak limiter, loudness check). Standalone uv scripts. | `studio crosstalk-gate`, `studio master <wav>`, `studio declick` | [audio/README.md](audio/README.md) |
| **Episode format** | The parser for an episode's Markdown files (draft, transcript, layout, published transcript): a lark grammar, JSON in and out, and the fixtures that both it and the Descript toolkit's draft parser are tested against. Also the draft formatter and checks: every tape line a cut of the recording, no word lost in cleaning, glossary terms spelled right. A uv Python project. | `studio draft fmt`, `studio draft lint`; `cd episode-format && uv run episode-format` | [episode-format/README.md](episode-format/README.md) |
| **Capture** | Scripted screen recordings: a script drives a browser, and the tool records it with a drawn cursor and a log of every cursor action. | `studio cap <name>`, or `capture/cap <script.ts>` | [capture/README.md](capture/README.md) |
| **Render box** | Renders on one large EC2 instance in your own AWS account instead of a laptop. A [Pulumi](https://www.pulumi.com/) program and a driver script. | `just box` | [render-box/README.md](render-box/README.md) |
| **Deck runtime** | The Slidev install, add-on and neutral theme that Motion Script decks build with. Not run directly. | | [deck/README.md](deck/README.md) |

`studio` (`bin/studio`) is the command for a project: a folder with a `studio.yaml`, one markdown script per video, and its media. It runs Motion Script on the project and reaches the other tools from there (`studio pull` reads a cut from Descript, `studio cap` runs a capture, `studio audio` cleans up a take's sound). `just <tool>` runs a tool from this checkout; with no arguments it prints the tool's commands.

The Descript toolkit works without the rest. The other tools assume Motion Script is installed.

The repository starts from a single commit; see [HISTORY.md](HISTORY.md). It is in daily use for real episodes and videos. Expect rough edges outside the paths those exercised.

## Quick start

You need:

- A recent **Node** (22 or later; checked on 24 and 26) and npm
- **[just](https://github.com/casey/just)**, the command runner
- **ffmpeg** and **ffprobe** on `PATH`, and **pkg-config** (the native renderer's preview links ffmpeg's libraries through it: `brew install ffmpeg pkg-config`)
- **Python 3**, for face detection, masks, lip sync and frame checks
- Google Chrome, for deck capture and scripted screen recordings
- **[rustup](https://rustup.rs/)**, to build the native renderer once (without it, renders fall back to Remotion). Homebrew's `rustup` is keg-only: its `cargo` is in `/opt/homebrew/opt/rustup/bin`, which is not on `PATH` until you add it
- Optional: **[uv](https://docs.astral.sh/uv/)** (runs `src/tools/helpers/lightgrade`, `src/tools/helpers/auphonic-enhance`, the tools in `audio/` and `episode-format/`), **[DVC](https://dvc.org/)** (fetches the examples' footage)

```bash
just setup                  # npm install here, in descript/ and in deck/, and the pre-commit hooks
just setup-python           # a venv at .venv with requirements.txt
just test                   # unit tests: no keys or media needed
```

To have `studio` on your `PATH`, symlink `bin/studio` into a directory that is on it.

### Edit a Descript project

macOS only, with the Descript desktop app installed and signed in. Edits are live, so work on a clone.

```bash
just descript help              # every command
just descript list              # recent projects
just descript clone <project>   # a copy to work on
just descript info <project>    # media, tracks, compositions
```

The toolkit talks to Descript through the desktop app's session, which is not an official API and can change.

### Make a video

```bash
studio new my-video --deck      # scaffold a project
cd my-video
studio pull my-video <descript project> "<composition>" "<track>"   # takes and the cut from Descript
studio preview                  # Remotion preview and the deck's dev server
studio preview --engine=native  # the native player: real time with sound, scrub, frame comments (renderer/README.md)
studio review                   # → out/my-video-review.mp4: half size, frame/timecode/script burned in, to watch anywhere
studio still 15                 # one frame at 15 s
studio render                   # → out/my-video.mp4
```

`studio help`, run inside a project, lists the rest. `examples/` holds two projects to read and render. [docs/README.md](docs/README.md) has the steps from recording to render, [docs/building-a-video.md](docs/building-a-video.md) is the walk-through and [docs/msm-spec.md](docs/msm-spec.md) is the script format.

### The render engine

Videos are drawn by the native renderer in [`renderer/`](renderer/README.md): Rust and Skia, with ffmpeg to decode and encode. The composition is evaluated to a flat list of drawing operations per frame, and the renderer draws them. It writes the same kind of file Remotion does; on the one project timed with both, it took under a twelfth of the time. Remotion is still there as `--engine=remotion` (or `STUDIO_ENGINE=remotion`), and the preview still runs in Remotion Studio.

The renderer is built once, by `cargo build --release` in `renderer/`, which takes minutes the first time. `renderer/rust-toolchain.toml` pins the Rust version, and rustup fetches it. The first render with no renderer built does the build itself, with rustup's cargo when it can find one (`rustup run <pin> cargo`, else `~/.cargo/bin/cargo`, else the `cargo` on `PATH`) and says which; without cargo, or when the build fails, it renders with Remotion and says to install rustup. Overlays the native renderer does not draw yet (cards, panels, title pills, confetti) send that render to Remotion, with a warning naming them. How close the two engines are, frame by frame: [docs/native-renderer-parity.md](docs/native-renderer-parity.md).

## Keys

Every key is optional; a command that needs a missing one says so. [.env.example](.env.example) lists them all with what each is for. Copy it to `~/.config/studio/.env` and fill in what you use. Keys are looked for in the environment, then `$STUDIO_ENV_FILE` or `~/.config/studio/.env`, then `<project>/.env`.

## Themes

One neutral theme, `default`, ships here. A brand's theme (deck CSS, logo, fonts, sound effects, render presets) lives outside this repo: in the project, or in a folder named by `STUDIO_THEMES_DIR`. See [docs/themes.md](docs/themes.md).

## Tests

`just test` runs Motion Script's unit tests and needs only `npm install`. `cd descript && npx vitest run` runs the Descript toolkit's. The tiers that need a browser, footage or a Descript login (`just test-deck`, `just test-examples`, `just test-fst`, `just test-fst-live`) are described in [CLAUDE.md](CLAUDE.md#tests).

## Contributing

[CLAUDE.md](CLAUDE.md) is the contributor guide and the fuller command reference, for people and for coding agents.
