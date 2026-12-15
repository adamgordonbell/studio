# Motion Script docs

Motion Script is the video tool in [Studio](../README.md): it compiles a markdown script, the takes it was spoken on, and a Slidev deck into a video, drawn by the native renderer ([`renderer/`](../renderer/README.md), Rust + Skia) or by Remotion. These docs cover it. The Descript toolkit has its own in [descript/docs/](../descript/docs/).

## How a video is made

1. **Record.** One or more takes: a camera, a screen recording, separate audio.
2. **Cut in Descript.** Motion Script never edits a video file. `studio pull` downloads the takes and reads the cut as keep ranges; each compile checks whether the cut moved.
3. **Write the script.** A markdown file holding the words as spoken (MSM, the Motion Script Markup). A bold word is an anchor, and cues under the paragraph hang things on it: a slide change, a caption style, a camera move, a screen capture. An italic word is an anchor that also clicks the deck.

   ```
   VIDEO head media/talk/head.mp4 edits=media/talk/Host.edits.msm
   VIDEO deck deck/talk.md

   Here's **my app**, and here's the **pipeline** that ships it.
   > [1]: slide app
   > [2]: click
   ```

4. **Draw the frame as a deck.** A [Slidev](https://sli.dev/) deck is the whole picture. Slides hold what is drawn (lists, diagrams, code, the layout) and leave holes where the camera and captures play. The deck is captured click by click on a virtual clock.
5. **Compile, look, render.** `compile` resolves every cue to a time from the transcript's word timings; the planner lays out layers; the renderer draws them. Check stills before rendering the whole thing.

The format is [msm-spec.md](msm-spec.md), the walk-through is [building-a-video.md](building-a-video.md), and the reasons are in [design-principles.md](design-principles.md).

## Running it

A project is a folder with a `studio.yaml`, one markdown script per video, and its media. It can live anywhere; `examples/` holds this repo's own.

There are two ways in, and they run the same code. `studio` (`bin/studio`) is for a project anywhere: run it inside the project and it finds `studio.yaml` (`studio help` lists its commands).

```bash
studio new my-video --deck                       # scaffold a project
cd my-video
studio pull my-video <descript project> "<composition>" "<track>"   # takes + cut from Descript
studio preview                                   # Remotion preview and the deck's dev server
studio still 15                                  # one frame at 15 s
studio render                                    # → out/my-video.mp4
```

`just motion` is for working in this checkout: the project is an argument, a name under `examples/` or a path. `just motion` alone prints every command.

```bash
just motion compile <project>          # sync the cut, detect faces, compile
just motion still 15 <project>         # one frame at 15 s
just motion filmstrip 0 60 <project>   # a grid of thumbnails
just motion lint <project>             # every check that needs no render
just motion render <project> --fast    # half-res render
just motion render <project> --changed # re-render only what changed
```

[CLAUDE.md](../CLAUDE.md) is the fuller command reference.

Generated files go to a cache, never beside the sources: `<project>/.studio/` for a project of its own, `~/.studio-cache/` (linked back as `.studio`) for an example in this repo. `shared` and `brand` are links too. A project's own repo should ignore `out`, `.studio`, `shared` and `brand`; `studio new` writes that `.gitignore`. `just motion eject <project> <dest>` writes a standalone Remotion project of the compiled video, to hand to someone who doesn't use Studio.

A deck builds with the Slidev install in [`deck/`](../deck/README.md), which needs its own `npm install` once.

## How it works

```
script.md + transcript.json → [compile] → timeline → [materialize] → deck videos → [plan] → composition.json → [render] → output.mp4
```

Four stages, each with a clear job:

- **Compiler** — deterministic parse of script.md against word-timed transcript. Produces flat tokens and actions. No decisions, no LLM.
- **Materialize** — turns a deck track's `slide`/`click` actions into a video (Slidev on a virtual clock, segment-cached). Only runs when a `VIDEO` points at a slides file.
- **Planner** — reads timeline + video metadata (face bounds, dimensions). Produces a stack of z-ordered layers with timed entries. Every visual decision happens here.
- **Renderer** — `evaluate()` (`src/compositor/`) turns composition.json into a draw list per frame, and the native renderer (`renderer/`, Rust + Skia) draws it. No domain logic. Remotion, a React layer engine over the same composition, is the other engine (`--engine=remotion`) and the preview.

## Making a video

[building-a-video.md](building-a-video.md): how a video is built now. The deck is the frame; what is drawn goes in the slides, what is filmed goes in the script. Worked from a product-launch video, with the tricks that came out of it.

Five projects in this repo to read and render: [`examples/kubecon-promo`](../examples/kubecon-promo/) (one webcam take, no deck; more scripts over the same take add kinetic type, title cards and stats, charts, photo cards and sound effects) [`examples/morph`](../examples/morph/) (the camera in a hole the deck moves), [`examples/vertical`](../examples/vertical/) (9:16 deck layouts: cut-outs, behind and over passes, headroom), [`examples/slides`](../examples/slides/) (a deck as the whole frame, 16:9 and 9:16, with a camera that moves between focus points) and [`examples/desk`](../examples/desk/) (camera moves, transitions, cards, callouts, panels and the grade, on the same take).

## Specs & architecture

| Doc                                                        | What it covers                                                                                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [architecture.md](architecture.md)                         | Pipeline stages, `studio pull`, the project layout (`studio.yaml`, `media/`, `lock/`, the pin), proxies, lip sync, grade, where outputs live, partial renders, the render lock |
| [design-principles.md](design-principles.md)               | Philosophy: thin compiler, smart planner, dumb renderer; drawn things in the deck, the camera in the script; the layers upstream of the script                                 |
| [composition-model-v2.md](composition-model-v2.md)         | Composition format, planner internals, z-order, entry typing                                                                                                                   |
| [msm-spec.md](msm-spec.md)                                 | Motion Script Markup — syntax, verbs, directives, anchors                                                                                                                      |
| [deck-spec.md](deck-spec.md)                               | Slide decks as word-anchored tracks: notation, materialize, the over pass, segment caching, `render --changed`                                                                 |
| [native-renderer-parity.md](native-renderer-parity.md)     | The native renderer against Remotion: sample frames of every real composition, full renders, what a native render does differently, the parity harness                         |
| [native-renderer-coverage.md](native-renderer-coverage.md) | What the real compositions use, what the draw list covers, and how each variant scores against Remotion                                                                        |
| [sfx.md](sfx.md)                                           | Sound effects cued by graphics: `sfx: auto`, the default sound per graphic event, `sfx=` per cue, the synthesised library, levels under the voice, spacing                     |
| [parallax.md](parallax.md)                                 | The camera moves (`camera push`, `punch`, `vertigo`, `arc`, `pullout`) and their way out: a desk shot as two planes, the clean plate per recording, cost, limits               |
| [transitions.md](transitions.md)                           | Camera switches and PiP transitions: behaviour, timing, motion blur (notation is in msm-spec)                                                                                  |
| [charts.md](charts.md)                                     | Animated bar and line charts: data inline or from a CSV, draw-on, a highlight on a spoken word, beside the head or full frame                                                  |
| [layers.md](layers.md)                                     | Layers behind the person: `behind=person` on any layer, the matte per recording, the occluder the native renderer draws                                                        |
| [effects.md](effects.md)                                   | A recording's colour look and teeth whitening, set in `studio.yaml` and drawn as shaders at render                                                                             |
| [editorial-type.md](editorial-type.md)                     | `type`: big words timed to the speech, laid out around the face, in front of or behind the person                                                                              |
| [titles-stats.md](titles-stats.md)                         | `stat` counters, `title … style=` cards (chapter, terminal, stamp, time jump), `tag` and the native lower third                                                                |
| [image-collage.md](image-collage.md)                       | `collage`: photos that pop in behind the speaker, each on the word that names it                                                                                               |
| [photo-cards.md](photo-cards.md)                           | `photo-card`: a still cut into layers by its person matte, big lines between them, one camera move with motion blur; `@freeze`, a card made from the camera's own frame        |
| [callouts.md](callouts.md)                                 | `screenshot` cards beside the face and hand-drawn `mark`s on them, targeted by OCR'd text                                                                                      |
| [descript/docs/](../descript/docs/)                        | Descript integration — edit maps, transcription, CRDT editing, sync workflow                                                                                                   |

## Operations & reference

| Doc                                                | What it covers                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [render-performance.md](render-performance.md)     | Where time goes (`STUDIO_TRACE`), the native engine, reading recordings vs proxies, keyframe limits, the render box's settings, dead ends  |
| [performance-baselines.md](performance-baselines.md) | `just bench`: the named cases on the public examples, what each measures, and the results per machine |
| [../renderer/README.md](../renderer/README.md)     | The native renderer: building it (the pinned toolchain), running it, how it works, what it does to match Remotion                          |
| [../render-box/README.md](../render-box/README.md) | Rendering on an EC2 box instead of the laptop: `just box`, cost, setup, the Remotion settings it needs                                     |
| [../capture/README.md](../capture/README.md)       | Scripted screen recordings: a browser driven by a script, a drawn cursor, the cursor log behind `zoom=auto`                                |
| [assets.md](assets.md)                             | Source video storage — DVC, adding new videos, freeing disk space                                                                          |
| [themes.md](themes.md)                             | Themes, brand assets and shared clips: what a theme folder is, where Studio looks (`theme_dir:`, `STUDIO_THEMES_DIR`), the neutral default |
| [fonts.md](fonts.md)                               | Fonts: `fonts:` in studio.yaml or a theme, the fallback chain, what compile writes into the composition, the bundled emoji                 |
| [background-plates.md](background-plates.md)       | `prep plate` / `prep fill`: panorama room plates, removing a mic from a shot, storing a plate                                              |
| [headroom.md](headroom.md)                         | `prep headroom`: a head the frame clips, completed on a taller canvas for cut-out and scaled layouts                                       |
| [generated-images.md](generated-images.md)       | `scripts/gen-image` and `scripts/key-image`: deck graphics from Gemini's image models, keyed to cut-outs                                  |
| [showcase-cookbook.md](showcase-cookbook.md)       | Recipes: regions, the camera's hole, clips, screen recordings in a deck                                                                    |
| [frame-pair-rubric.md](frame-pair-rubric.md)       | For an agent judging a rebuild against a reference, pair by pair                                                                           |
| [upstream-issues.md](upstream-issues.md)           | Known bugs in third-party tools                                                                                                            |

## Future / design explorations

These are designs or explorations — not descriptions of current behavior.

| Doc                                                                    | Status                                                                                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [future/native-renderer-roadmap.md](future/native-renderer-roadmap.md) | What comes after the native renderer: native preview, effects, extracted layers, editorial type; nothing built unless it says so         |
| [future/multi-speaker.md](future/multi-speaker.md)                     | Named video sources work; speaker labels and split-screen are design-only                                                                |
| [layout-problem-statement.md](layout-problem-statement.md)             | Overlay layout: how overlays are placed today, why per-component offsets break at other aspect ratios, and a proposed solver (not built) |
