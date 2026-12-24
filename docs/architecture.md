# Architecture

For design philosophy and principles, see [design-principles.md](design-principles.md).

## Pipeline

```
recording in Descript, cut there (+ deck/ for the slides)
  → [pull]         studio pull: the recording, the cut's keep ranges, Descript's word timings → media/<script>/
                   (or init: Whisper + an LLM draft, for a file that never went through Descript)
  → [human]        write <script>.md: the words, bold anchors, cues; and the deck's slides
  → [pre-steps]    Descript cut (pulled again when it changed), face bounds, foreground masks  → cache
  → [sync]         script edits → out/transcript.json (timings preserved)
  → [compile]      script + transcript → timeline (flat tokens and actions, globally timed); grade, lip sync and
                   the cut stamped on the entries; pre-cut sound; proxies for the commands that read them
  → [materialize]  a deck track's slide/click actions → out/deck-<name>/<name>.mp4 (+ regions, over pass)
  → [plan]         timeline + face data → out/composition.json (+ lock/<script>.composition.json)
  → [render]       out/composition.json → evaluate() → a draw list per frame → renderer/ (Rust + Skia)
                   → out/output.mp4 → out/<script>.mp4 in the project (or Remotion, --engine=remotion)
```

Four stages do the work — compile, materialize, plan, render — with pull (or init) and sync as the on-ramps. `just motion compile` runs everything up to and including plan; `just motion render`, `still`, `clip`, `filmstrip`, `compare` and `preview` all run it first (`ensurePipeline` in `src/commands/pipeline.ts`), so the composition is never stale.

### Pull and init

`studio pull <script> <descript project> "<composition>" "<track>[:name]" …` brings a take into a project (`descript/cli/pull-take.ts`): each track's recording as Descript has it (`media/<script>/<name>.mp4`), the composition's keep ranges (`<Track>.edits.msm`), Descript's word timings (`<name>.words.json`: rewritten whenever it doesn't already hold them, since the keep ranges are cut on Descript's words and another transcription of the same recording drops a word that starts a keep), a `project.yaml` linking the composition (compile follows it from then on) with a `take:` record, a `recordings:` line per track in `studio.yaml`, and the `VIDEO` lines in the script. A script with no words yet gets the cut's words, a sentence a line, and `studio new`'s "nothing recorded yet" note goes. A project's new script starts from its newest other script's header: `FRAME`, `KIT`, `OUTPUT` and the directives above its first words, but not its deck line or the `active` and `slide` lines that name it, so the new script compiles before it has a deck. No Whisper pass is needed.

A composition can play several sources: an interview, a narration, an overdub. Each has its own keep list (`compositionCuts` in `descript/lib/composition-source.ts`), with `# at <ms>` after a keep saying when the composition plays it. `pull` writes the tracks it was asked for and names the sources it was not. Compile does not put them back together: it times a script on its first `VIDEO`'s keeps, back to back.

`just init <example> [video]` is the path for a file that never went through Descript: Whisper transcription, then Claude drafts an initial script with anchor suggestions (`src/compiler/init.ts`). Whisper and face-detection results are cached by content hash in `~/.cache/studio/` (`src/lib/cache.ts`), so re-running on the same footage hits no API twice.

### Pre-steps

Before compile, `ensurePipeline` makes sure each recorded `VIDEO` has face bounds (from its analysis store, below) and a foreground mask when the script uses `bg=blur` (`src/tools/helpers/generate-mask.py`). Deck tracks are skipped: their video is drawn, has no face, and is rendered seekable already. These only need the inputs, which is why they run before compile rather than as stages.

### The analysis store

What Studio measures on a recording's frames lives in one store per recording, keyed by its picture hash and by source time, and every script and layout that reads the recording shares it (`src/store.ts`). It is a directory in the project's cache, beside the proxies: `analysis/<picture hash>/` holds

- `manifest.json`: the recording, what each script's cut keeps of it (`keeps`, by script), what each script's layout draws through the person matte now (`needs`), and `eager` for a camera (studio.yaml `recordings:`);
- `faces.json`: every face sample made, with the ranges sampled (`src/store-faces.ts`);
- `person.<quality>.json` and `person.<quality>.<n>.mp4`: the person matte's index and its chunks ([layers.md § Mattes](layers.md#mattes));
- `depth.json` and `depth.<n>.mp4`: the depth video's, when asked for (`studio analyse --depth`; [layers.md § Depth video](layers.md#depth-video)).

Word timings stay the recording's own sidecar (`<video>.words.json`), as before.

**When it is computed.** When the cut changes, the first compile after it (after `studio pull`, or after a re-cut in Descript, which compile pulls) writes the new keeps. Already-made ranges are reused, and only source ranges no cut kept before are analysed. A layout edit changes only `needs`, which lie inside the keeps, so it never starts analysis on a camera.

- **Faces** are made at compile, because the planner needs them: the keeps padded by 2 s, or the whole recording without `edits=`. The detector samples a fixed frame grid, so a sample is the same whichever script asked for it. The planner gets every sample, and drops those outside its cut when it maps them through it.
- **The person matte** is made for every kept range of a camera, by a background worker (`src/tools/analysis-worker.ts`): one on the machine, at `nice 15`, started by compile, working a piece (10 s of footage, about a minute here) at a time, needs before keeps. A recording that is not a camera gets a matte only where its layout needs one, as before.
- **On Apple silicon** the matte is made by the one pass (`src/tools/helpers/analyse-onepass.swift`, `src/tools/onepass.ts`, [layers.md § One pass](layers.md#one-pass)): a hardware decode, about twice person-matte.swift's speed. A camera with teeth whitening has its matte made at compile instead, with the mouth track, from one decode of each kept stretch; the worker then finds those stretches done.
- **The preview never blocks.** `compile` and `preview` return at once. The composition names the matte's index either way, so the lock does not depend on how far the worker has got. The native preview draws the plain picture where the matte is not made yet, with no cut-out and the layers behind the person in front. It shows `matte NN%…` in its bar, and as pieces land it evaluates again only the frames that draw through a matte (`src/render/preview-list.ts`).
- **A command that writes frames waits.** `render`, `still`, `clip`, `filmstrip` and `compare` make what their composition draws through the matte first, in the foreground. They take turns with the worker through one lock (`~/.cache/studio/analysis.lock`, held for one piece at a time).

`studio analyse` does the store's work now, in the foreground, and prints how long it took; `--status` reports how much is made; `--depth` also makes each recording's depth video over its cut (nothing draws it yet, so no worker makes it unasked). Compile records the cut's keeps in the store of every cut recording, not only a camera's, so `--depth` knows them. `STUDIO_ANALYSIS=off` starts no worker: the examples test sets it, and so does any vitest run. `STUDIO_ANALYSIS=separate` (or `onepass`) chooses the helpers that make the matte and the mouth track; beside `off` it is `off,separate`.

**Migration.** A person matte made before the store (`analysis/<hash>.person.<q>.json` and its chunks) is moved into the store on first use, renamed and not remade. Face positions from before the store are read into it once and not detected again: the whole-file `<video>.faces.json`, a script's own `<video>.<script>.faces.json` (keyed by the picture and its cut, read while that cut is current), the global face cache, and a script cache's `face-bounds-*.json`. The matte index's path in a composition moved from `.studio/analysis/<hash>.person.balanced.json` to `.studio/analysis/<hash>/person.balanced.json`, so a lock that names one shows that one-line change (`examples/kubecon-promo/lock/kubecon-masked.composition.json`).

Before those it pulls the cut from Descript (`syncFromDescript`) and runs `ensureKeepCoverage`: a host file in the old layout's `inputs/host/` made by `prep/prep-headroom.py --keep` is processed only over its `.edits.msm` keeps (black elsewhere) and carries `<file>.keeps.json`. If the freshly pulled cut reaches outside the processed ranges, that file is remade from the recorded command (one made by the retired `prep whiten --keep` is warned about instead) before face detection, so face bounds (keyed by content hash) and proxies (by mtime) follow it. Foreground masks are cached by existence only, so a regraded video's mask is deleted and rebuilt.

### Proxies

The composition names the recordings themselves (`media/…`), never a proxy, so the lock and `--changed` do not depend on any cache. There is one kind of proxy (`ensureProxies` in `src/compiler/proxies.ts`, `out/proxies/<hash>.proxy.mp4`): the whole recording, 1080 on its short edge, a keyframe every 6 frames, every frame at its own time (`-fps_mode passthrough`), with no cut, no lip-sync shift and no grade, so deleting one never breaks anything. A recording gets one when its short edge is over 1080, or when its keyframes are more than 10 s apart (then at its own size); anything else is always read directly. The keyframe spacing comes from packet flags over two 60 s windows (start and middle), remembered per file by mtime and size in `out/proxies/probes.json`. A new-layout project keeps its proxies and pre-cut sound once, beside `decks/` in its cache, and each script's `out/proxies` and `out/audio` is a link to them (`sharedOutDir` in `src/paths.ts`), so a second script on the same take builds nothing; a folder from before is moved in on the next compile.

Which file a render reads is decided in one place, `propsFor` in `src/commands/pipeline.ts`: for the commands that read proxies (preview, still, filmstrip, compare, clip, `--fast`) it writes `out/composition.proxied.json` with each recording that has a current proxy swapped for it, and a recording whose proxy is missing is read as it is. Their compile builds the proxies, as does `just motion compile`. The full-quality render (`render`, and `--4k` on the box) reads `composition.json` as it is: the recordings, at full size, and never builds or touches a proxy. A `--range` or `--changed` render reads what the output it splices into was rendered from, recorded as `reads` in the output's `.built.json` (by output name when there is none: `output.mp4` the recordings, `output-fast.mp4` the proxies), so one output never mixes the two.

So a punch-in or slow zoom in the full render reads the recording's own pixels; on the proxy paths it reads 1080 and is softer, which is accepted for a preview. The full render's final encode is x264 crf 14 with either engine (18, Remotion's default, for `--fast`), and `scripts/grade-whiten.py` grades at quality 80. `scripts/quality-bench.py --fixture <project>` measures the full-quality path on a quality-test project (its header says what the project holds) against the same render with the lossy steps taken out; run it after changing a grade or encode setting. Proxies and the pre-cut sound (`out/audio/`) are swept by `motion cache gc` when no script of the project names them and nothing has used them lately.

### Frame use

`motion frame-use <script|file>` is a lint for layout and pacing read from rendered frames (`src/tools/helpers/frame-use.py`, wrapped by `src/tools/frame-use.ts`). It needs no source data, so a reference video from another channel can be measured the same way as a render.

- **Use.** A sampled frame (one a second) is cut into square cells, 9 across the short side. A cell is empty when under 1.2% of its pixels sit on an edge: flat fills, soft gradients and blank panels inside a capture all read as empty. The share of non-empty cells is the frame's use.
- **Change.** Each cell is reduced to one average colour; a second is a change when over 4% of cells differ from the second before. A cut, a click, a new row and a moving crop all count. A head talking in place mostly does not, and with a composition the head's cells are left out while it is a picture-in-picture (`headTrack` reads the camera hole's region keys from the `pip-region` layer).
- **Report.** Sparse stretches (under 55% in use) labelled moving / slow / still; holds with no change for 6 s, or 12 s where the head fills the frame; the ten least interesting moments (use, marked down the longer nothing has changed) with a sheet that hatches the empty cells; and for each `--place`, the best single spot for the whole video with the stretches where it sits over content, and a plan that moves only when another spot is clearly emptier and never for a picture under 4 s. A portrait frame keeps its lower right and bottom edge out of placements, where a shorts player draws its buttons and title.

What it cannot see: importance (a plain end card scores like a mistake), and content hidden under the head. Thresholds were set on one 9:16 video and two reference shorts.

### Deck layout

`studio lint <script>` runs every check that needs no render on the last compile: the composition warnings compile prints, then these deck checks (`src/tools/lint.ts`). Lint alone adds `face-covered`: it evaluates the frames a graphic is on (the native render's draw lists; `src/compositor/face-cover.ts`), maps each face sample through the picture showing it, and warns, with the cue's script line, the time and a fix, when a graphic painted over that picture covers 30% of the detector's face box (hairline to neck) or 10% of its eyes-to-mouth band for 0.3 s or more. What is drawn behind the person or under the face's picture, an opaque cutaway over 85% of the frame (a full chart, a title card's backdrop) and what is drawn over it, a card with `dim=`, captions and marks are not counted; type on the chest under the chin stays below the band; a 9:16 card under the chin touches only the chin, below the band. `motion deck-layout <script>` runs the deck half alone. It checks the slides against what covers them (`src/tools/helpers/deck-layout.py`, wrapped by `src/tools/deck-layout.ts`). It reads the last compile's deck capture (`deck.mp4` holds the slides alone: no camera, no shots, no captions, and no `<Over>` content, which is its own pass), the holes (`deck.regions.json`), the clicks and the composition, and looks at each deck state once, just before the next click. It reports content (anything with edges, as in frame use) in the caption lane while captions are on (the captions' region while a slide shows it, for `caption-style pos=region:<id>`; else their `y=` ±6%, or `--lane`), and content inside a hole, which the camera or a shot covers so it never shows: draw that in `<Over>` or move it. Lint also reports type too small to read: before the deck checks it opens each deck state in a browser and measures every visible run of text in the frame's pixels (`src/deck/text-cli.ts`, written to `deck-<name>/<name>.text.json`, measured again when the deck capture changes), and type under 1.5% of the frame's height (29 px on 9:16, 16 px on 1080p; `--min-text`) outside the holes is named, once per slide. The floor was set on three real 9:16 shorts: their 31–33 px labels read on a phone, the 26–27 px text did not. A round hole (a border-radius of 40% or more) is checked inside its ellipse, so the ring a slide draws around the camera and the slide in its box's corners are not counted. A hole inside another (the head's corner inside a full-frame capture) is not counted as the outer hole's content, and a state under 0.9 s is skipped, being still mid-transition.

### Lip sync

A camera through a capture card arrives later than a microphone through an audio interface, and a wireless mic later than its camera: one steady offset per recording, different for each setup (desk takes measured 48–100 ms picture-late, a Pocket take 150 ms picture-early; about 45 ms of early sound is noticeable). `just motion lipsync <example|file> --write` measures it and keeps the reading beside the recording as `<video>.sync.json`, named by the hash of its picture and sound together (`pictureSoundHash`), so a new audio track on the same picture needs a new reading.

- **Measure** (`src/tools/helpers/measure-lipsync.py`): on p, b and m the lips shut and part, and the sound's high band returns at the instant they part. It finds every short lip closure (MediaPipe face landmarks, each frame on its own) and the matching jump in the audio; wrong pairings scatter, the real offset is one peak about 17 ms wide. No transcript: word timings are not accurate enough. It reads four 45 s windows, the most talkative in each quarter, and the whole take when those hold too few lip events; about 80 s for a 6-minute 4K take. It needs a mostly frontal face. Checked on the GRID corpus (studio speech in sync: +3 and −12 ms on two speakers). Follow mode, checked by moving a finished render's sound (`--shift-ms`): a 118 s render read 33 ms late, +100 ms read 67 ms early and −80 ms read 114 ms late, each within a few ms of the shift. Besides the offset it reports `quarters`, `buckets` (the offset in 2 to 8 equal buckets of about 20 s, with event counts) and `trend`: a line through the lip events' offsets against time, in ms per minute with its standard error, which says "no drift the events can show" when the slope is under two standard errors and gives no slope at all under 15 events or a 30 s span.
- **Follow the face** (a finished video): the head is full frame, then a small picture-in-picture in a corner, then a column, with full-screen slides between. One crop cannot hold all of that. When the face samples (a face-bounds file's, or the landmark model's every 20 s; a file under five minutes with neither gets a denser look) do not hold still in one place for 90% of them, or only a small-face search finds the face, the crop follows it: BlazeFace on the whole frame and on overlapping tiles of a 1920 px decode, twice a second, finds the largest confident face (an avatar on a slide is smaller); the file splits into stretches where the box holds still (a move of 0.6 face heights or a 40% size change starts a new one; one or two missed samples do not); each stretch is cropped at the file's own resolution and enlarged to the landmark model's input, so a 21%-wide picture-in-picture in 4K is read from about 800 px; a frame whose face is not the stretch's face is dropped, so no crop straddles a jump. Stretches with no face are skipped, and `coverage` says how much of the file had a readable face; `segments` lists each stretch's offset. A file under five minutes is read whole. A raw take's face stays put, so it takes the one-crop path unchanged. Compile notes a camera recording (one with face positions) that was never measured, and `studio status` shows each recording's reading. `--follow` or `--fixed` forces either; without either, one crop that reads nothing (no face in it, too few lip events) tries following the face before giving up. A face under about 90 px tall in the file rarely gives lip events (a half-size 9:16 render's 64 px picture-in-picture gave no clear peak), and the failure says so. That 118 s render takes about 75 s. A render has its own piece-by-piece jitter: a 29.97 fps camera in a 30 fps render shows each piece's frames 0–33 ms late depending on where the cut falls against the camera's frame grid, so stretches of the same render can read a frame apart with no drift at all.
- **Apply** (`applyPictureShifts` in `src/pipeline.ts`): the sound is the master clock (words, cues and the Descript cut are in its time), so the picture moves. Every piece of the recording's picture (video, PiP and mask entries, and a `clock=live` shot) starts the offset later in the recording, or earlier for a picture that is early, never before its first frame; the sound's entries are not touched. The renderer hands each tag that start as a fraction of a frame (`exactSrcFrame` in `src/renderer/utils.ts`), so the tag shows the camera frame on screen at that instant; rounded to a whole output frame, a 29.97 fps camera under a 30 fps output missed by a frame at some cuts. Nothing is baked into a proxy. An offset under 15 ms is left alone. Face bounds are not re-timed: they are sampled every 200 ms, and the shift is three frames.
- **Check** (`tests/lipsync-shift.test.ts`): a clip with a white frame and a click once a second shows what the render's piece arithmetic or a baked copy did to the picture against the sound, to a fraction of a ms, in a few seconds and without lips. Use it, not a real take, when changing how the shift is applied.
- **Bake** (`lipsync <file> --bake <out>`): a corrected copy for a file that leaves Studio. It moves the sound (real silence added, or the start trimmed) and copies the picture; a timestamp offset in the container is not kept by every player.

Nothing measures on its own: a recording with no `.sync.json` plays as it is.

### Grade

A recording's white balance and levels, applied by the renderer instead of baked into a re-encoded copy, and kept beside the recording as `<video>.grade.json`, named by its picture hash (`pictureHash`). The pattern is lip sync's: measure, sidecar, compile stamps, renderer applies (`src/tools/grade.ts`).

- **Kind:** studio.yaml says what each recording is, named as its `VIDEO` line names it (`recordingKinds` in `src/project.ts`):

  ```yaml
  recordings:
    launch/head: camera
    launch/screen: screen
  ```

  `studio pull` writes a line per track it brings (the take's recording `camera`, the others `screen`, a line already there kept); a recording added by hand gets one typed. Compile (`gradeAction`) measures a `camera` that has no current sidecar, keeps the sidecar and grades it, printing `Grade: measured head (camera) …` (once; a recording that changed is measured again, said so). A camera whose take record says its picture was graded into the file (`picture.grade: cut` or `full`, by `prep whiten`) is never graded again. A `screen` is never graded. A recording with no kind, and every old-layout project, gets only what a sidecar says.

- **By hand:** `just motion grade <example|file>` prints the grade; `--write` keeps it. On a project with more than one recorded `VIDEO`, `--write` writes the one camera when studio.yaml names exactly one, and otherwise needs `--video <name>`, which also forces a screen (`pickGradeVideos` in `src/commands/script.ts`).
- **Measure:** `lightgrade filter` (`src/tools/helpers/lightgrade`, a uv script; `STUDIO_LIGHTGRADE` names another) on one frame (`--at <s>` chooses it): a quarter of the way through the cut's kept time, mapped back to the recording, so the frame is one the video shows (`gradeSampleS`); a quarter of the way into the file when there is no cut, as `scripts/grade-whiten.py` samples it. A black frame (a `prep headroom --keep` file is black outside its cut) or one lightgrade reads as NaN is passed over for another share of the kept time (a half, three quarters, …); with none left, the error names `--at`. grey-world gains over the low-saturation pixels, then the 0.5th and 99.5th luma percentiles to 6 and 240. The result is one straight line per channel, out = (in × gain − black) × scale + 6 on 8-bit values; the sidecar holds the gains, black and scale as lightgrade prints them.
- **Apply:** compile (`applyGrades` in `src/pipeline.ts`) stamps the grade on every entry that shows the recording (video, PiP, live shot, overlay, and the mask cut from it), never on its sound. `SrcVideo` puts it on the picture as a CSS `filter: url(#…)`, and `CompositionVideo` defines one SVG `feComponentTransfer` per distinct grade at the root (`src/renderer/grade.tsx`): `type="linear"` per channel, slope = gain × scale, intercept = (6 − black × scale) / 255, with `color-interpolation-filters="sRGB"` because lutrgb works on the gamma-encoded values (the SVG default, linearRGB, does not). Proxy and recording, both tags, preview and render get the same filter, since nothing is baked into the proxy. A still matched `lutrgb` applied to the same ungraded still bit for bit.
- **Off:** `grade=off` on a `VIDEO` line plays that recording as recorded, whatever its kind. A recording with no kind and no sidecar, or a sidecar made on another version of the file (warned), plays as it is.

Teeth whitening is drawn at render too, from a mouth track (`teeth:` in studio.yaml `effects:`, [effects.md](effects.md)). The old `prep whiten`, which baked grade and teeth into a re-encoded file, is retired; a camera graded by it is not graded again when its take record says so (above), and a recording with no kind is graded only by a sidecar, so a take whitened there should not be given one.

### Sync

When the author edits script text (fixing a word Whisper got wrong), the transcript needs to stay in sync. Sync (`src/compiler/sync.ts`) uses LCS alignment to walk script and transcript side-by-side:

- Words that changed: update the transcript `text` field, preserve timings
- Display-only changes (inline rewrites like `[gonna|going to]`): no transcript change needed
- Large divergences: rejected with a sliding-window check

Sync always runs as the first step of the pipeline; it is cheap (<0.5 s).

### Compile

A deterministic compiler: parse `script.md` (PEG grammar in `src/compiler/grammar/`), resolve anchors against the word-timed transcript (`src/compiler/resolve.ts`), flatten to a timeline (`src/compiler/flatten.ts`) — flat arrays of tokens and actions, all globally timed. Directive changes (camera, captions, theme, switch, etc.) are emitted as verb actions in the same actions array. With `cuts=`/`edits=` on a `VIDEO`, an edit map (`src/compiler/edit-map.ts`, `cuts.ts`) maps source time to composition time. A cut recording is played in its own time: the planner works in composition time, then `postProcessEdits` splits each of its video, PiP and mask entries at the keeps and stamps where each piece starts in the recording (a video's `sourceStartMs`; a PiP's or mask's `startMs`, with `atMs` its place in the composition), and the renderer plays every piece from the recording (or its proxy, which has the same timing). Its sound is one file, `cutAudioEntries` and `ensureCutAudio` in `src/compiler/proxies.ts`: the keeps joined from the recording, exact to the sample, 16-bit WAV under `out/audio/`, rebuilt only when the recording or the cut changes, and played by a single audio entry from its start. Pieces of sound cannot do this: a piece can only begin on an output frame, so each cut would land up to half a frame from where Descript made it. No LLM involved — if an LLM is needed to compile, the format isn't well-specified enough. The orchestration is `src/pipeline.ts`.

### Materialize

A `VIDEO` whose source is a Slidev entry file (`VIDEO main ../slides/slides.md`) is a deck. After compile has timed every action, `src/deck/materialize.ts` folds that deck's `slide`/`click` actions into absolute states (`[{atMs, slide, click}]`) and renders the deck to `out/deck-<name>/<name>.mp4` with `src/deck/render.ts` (Slidev on a virtual clock; also runnable by hand as `just deck`). The planner then sees an ordinary video track.

It is the one stage between compile and plan because it needs the timeline (click times come from anchors) and writes something plan reads as an input. It is idempotent and cached. `src/deck/hash.ts` owns every "is this still current?" question for a deck, all built from the same hashes (one over the whole deck, one per slide, each slide's including the components it uses): the whole video's state in `out/deck-<name>/state.json` (when it matches, nothing runs), each segment's cache key (when it doesn't, only the segments the change touched are re-captured), each segment's encoded chunk, and the per-slide hashes `render --changed` compares. One `CAPTURE_VERSION` there invalidates all of it. A deck with `<Over>` content is captured once, on two pages driven by one loop (one shows the slide without the over content, the other the over content alone with alpha): every click and clock step goes to both before either takes its picture, and the pictures are taken in parallel, so `<name>.mp4` and `<name>.over.webm` are the same instants and the second costs little extra time. A large capture is split into runs captured by several browsers at once, as Remotion renders frames on several tabs; a deck frame depends on what came before it, so each run assumes it starts from a settled slide, and an in-order pass afterwards re-captures the few segments where that was wrong. Each segment's chunks are encoded as soon as it is captured. One run at a time per deck (a lock in the deck cache), so a preview and a compile don't build the same deck at once. What each slide depends on comes from the deck's build, not from reading its text: the add-on's Vite plugin (`deck/addon/vite.config.ts`) writes the bundler's import graph into the build as `studio-deps.json` (each slide's files, and every file of the deck's own in the bundle), so a slide's hash is its text plus the contents of the files it imports, and "does this deck have regions or over content" is "is the add-on's Region, Clip or Over in the bundle". The build is kept under a hash of all the deck's sources, which needs no build, and that hash is what the whole-video check uses; the per-slide hashes are worked out after the build. A build without the manifest (a deck without the add-on, or a Slidev that names slide modules differently) falls back to reading component tags from the text. The capture still checks the page and stops if it shows a region or over content neither found; a component picked by a run-time string is the one thing no build can see. The browser runs animations on its main thread (`--disable-threaded-animation`): on the compositor thread, a screenshot could beat a just-seeked animation, and the first frame after a click sometimes showed an element at its end state. What is left between two captures of the same deck is a few frames differing by a few brightness levels in a few dozen pixels, during scale and blur animations. The file a `<Clip>` plays is not read from the slide either: the capture records it with the clip's region (`RegionBox.src`), and the pipeline reads the clips from the regions file. `just test-deck` builds and captures `fixtures/deck-capture` with Slidev and a browser (about 25 s; not part of `just test`) and checks the manifest, frame counts, the region record, the over layer and two reference frames: run it after upgrading Slidev, Vue or Playwright. Details and measurements: [deck-spec.md](deck-spec.md).

### Plan

The planner (`src/planner/plan-composition.ts`) reads the timeline plus video metadata (face bounds, dimensions) and produces `composition.json` — a stack of z-ordered layers with timed entries. Every visual decision happens here: theme resolution, video layout, caption pagination, zoom computation, overlay timing, switch transitions and PiP runs. Format: [composition-model-v2.md](composition-model-v2.md).

Face bounds are sampled in recording time and planned in output time. A cut recording's samples go through its cut first (`faceSamplesToOutputTime` in `src/pipeline.ts`, `EditMap.samplesToComposition`): the samples from cut-away parts are dropped, a stretch the cut plays twice gets its samples twice, and the result is in output order even when the cut plays a later take first. Each sample keeps the output stretch its take plays in (`keepMs`). A lookup by time (`getFaceBoundsAtTime`) takes the nearest sample from the take on screen, and the face-jump lint never compares two samples across a seam. `motion lint` and `motion face-jumps` read the face bounds through the cut the same way (`loadFaceSamples`), and face-jumps maps its expression snaps through the cut as well.

### Render

`just motion render <example>` turns `composition.json` into a draw list and draws it with the native renderer. `evaluate()` (`src/compositor/`) takes the composition and a time and returns that frame's flat list of ops in layout pixels, already eased, cropped and ordered: pictures (a source frame or a still, with its crop, opacity, border, shadow, grade and blur), fills and caption pages. `studio-render` (`renderer/`, Rust + Skia, ffmpeg for decode and encode) draws the list and encodes it ([renderer/README.md](../renderer/README.md)). The composition's meaning stays in TypeScript; the renderer knows nothing about components. `src/render/native.ts` writes the list and runs the binary.

Remotion is the other engine: `--engine=remotion` (or `STUDIO_ENGINE=remotion`) renders the composition with the React components in `src/renderer/` ([§ Renderer structure](#renderer-structure)). Both write the same kind of file, and the record says which made it. Without `--engine`, a render falls back to Remotion when the frames it draws use a component that has no ops (cards, panels, title pills, confetti), or when the native binary is not built and there is no cargo to build it; with cargo, the first render builds it, with rustup's cargo when there is one (a cargo that is not rustup's, such as Homebrew's, ignores `renderer/rust-toolchain.toml`). An explicit `--engine=native` fails without the binary and leaves such components out, with a warning naming them (`chooseEngine` in `src/render/native.ts`). How close the two engines are: [native-renderer-parity.md](native-renderer-parity.md). `still`, `clip`, `filmstrip` and `compare` choose their engine the same way, looking only at the frames they draw. `preview` is Remotion Studio, or the native window with `--engine=native`.

The output is written to `output.partial.mp4` (AAC priming: [render-performance.md](render-performance.md#aac-priming)) and moved into place complete, followed by `output.built.json` — a record of the composition and each deck's hashes and clicks it was rendered from.

**Partial renders.** `render --range s-e` re-renders a time range and splices it into the previous output; `render --changed` works the range out by diffing `output.built.json` against the current build (`src/changed.ts`: an edited entry → its old and new spans; a moved click → where the deck shows a different state; a changed theme or duration, or another engine → a full render). A partial render uses the engine its output was rendered with unless `--engine` says otherwise; an output whose record names no engine was Remotion's, so the first `--changed` into it with the native engine renders in full. Windows closer than 3 s merge, each widens to the old output's keyframes, and the rest of the video is stream-copied. Details: [deck-spec.md § Range renders](deck-spec.md#range-renders).

**The render lock.** `render`, `render --range/--changed` and `clip` hold `out/.render.lock` (`src/render/lock.ts`) while they write into the out dir. A second one refuses, naming the holder; `preview`'s watcher waits for it before recompiling, since compile rewrites `composition.json` and the deck videos that a running render reads by path. A lock whose process is gone is stale and taken over. Output paths and the partial/built naming live in `src/render/outputs.ts`.

## Key paths

- `src/cli.ts` — the `motion` CLI: usage, argv parsing and dispatch only (nothing runs on import)
- `src/commands/` — the command bodies: `pipeline.ts` (`ensurePipeline`, sync, `--captions`), `render.ts` (full render, `--range`/`--changed` re-render, `clip`, under the lock), `qa.ts` (still, filmstrip, compare, explain, cues, face-jumps), `script.ts` (normalize, add-cue, avsync, lipsync, grade), `data.ts` (DVC), `preview.ts`
- `src/pipeline.ts` — the compile stage end to end (parse → resolve → flatten → materialize → plan) and its file I/O
- `src/paths.ts` — `getOutDir(projectDir)`: where an example's `out/` really lives (see below)
- `src/changed.ts` — what changed since the last render, for `render --changed`
- `src/compositor/` — `evaluate()`: a composition and a time → a draw list (`types.ts` is the contract with `renderer/`)
- `renderer/` — `studio-render`, the native renderer (Rust + Skia): a draw list in, H.264 or PNGs out ([renderer/README.md](../renderer/README.md))
- `src/render/` — the render machinery: `lock.ts` (the render lock), `outputs.ts` (partial/built naming, atomic writes, landing a finished output), `native.ts` (choosing the engine, writing the draw list, running `studio-render`), `remotion.ts` (the `npx remotion render` call), `splice.ts` (range → frame windows → keyframe-widened parts → stream-copy or one-encode splice, cadence check), `built.ts` (what an output was rendered from)
- `src/verb-registry.ts` — single source of truth for verb metadata (planning, layer, payload extraction)
- `src/types/timeline.ts` — compiler output types (Token, FlatAction, Timeline)
- `src/types/composition.ts` — planner output types (Composition, Layer, LayerEntry)
- `src/compiler/` — parse (`parse.ts`, `grammar/`), resolve, flatten, sync, edit maps, proxies and pre-cut sound (`proxies.ts`), init
- `src/deck/` — materialize (`materialize.ts`), the virtual-clock Slidev renderer (`render.ts`, run from the command line as `render-cli.ts`; its parts are `clock.ts` the page's clock, `build.ts` the Slidev build, `browser.ts` the deck in a browser, `segments.ts` what a segment is, `encode.ts` frames to videos), deck hashing (`hash.ts`), anchor clicks
- `src/planner/plan-composition.ts` — the planner (timeline → composition.json), with `video.ts`, `captions.ts`, `zoom.ts`, `directives.ts`, `lint.ts` beside it
- `src/renderer/CompositionRenderer.tsx` — the Remotion engine's orchestrator (layers, dispatch); also the preview
- `src/renderer/ComponentRegistry.tsx` — maps entry.component strings to React components
- `src/renderer/SrcVideo.tsx` — every video the renderer plays (`<Video>` from `@remotion/media`, or `<OffthreadVideo>` under `REMOTION_OFFTHREAD_VIDEO=1`); `grade.tsx` — the grade filter
- `src/tools/grade.ts` — measuring a recording's grade and deciding when compile grades it
- `src/parallax.ts`, `src/tools/plate.ts`, `src/compositor/parallax.ts` — the push with depth: which windows need it, the clean plate per recording (`src/tools/helpers/parallax-plate.py`) and a near object on it (`src/tools/helpers/plate-near.py`), and the room / plate / person ops ([parallax.md](parallax.md))
- `src/renderer/components/` — visual components (ContinuousVideo, PipLayer, AnimatedImage, TitlePill, CaptionPhrase, etc.)
- `src/renderer/motion-blur.tsx`, `switch-runs.ts` — motion blur and switch-window timing for transitions ([transitions.md](transitions.md))
- `src/lib/cache.ts` — the global `~/.cache/studio/` cache for Whisper, face detection and Descript downloads
- `examples/` — example video projects; `fixtures/` — feature tests in the same layout. Background loops any video can use are linked into a project as `shared/` from its theme or `$STUDIO_SHARED_DIR` ([themes.md](themes.md))
- `tests/` — vitest test suite

## Video project structure

A video project is a folder with `studio.yaml` at its root (`src/project.ts`). `studio new <name>` makes one (`--deck` adds `deck/<name>.md`, a deck as the frame with the camera in its `host` hole, and `--frame 9:16` makes it portrait: `aspectRatio: 9/16`, `canvasWidth: 552`, which keeps a 16:9 deck's 980-wide canvas height so slide sizes carry over; the deck needs no `package.json`, since the first compile links Studio's Slidev runtime, add-on and theme, fonts included); `studio` run anywhere inside finds the root the way `git` does.

```
my-video/
  studio.yaml              name, brand, `recordings:` (camera | screen per VIDEO), `fonts:` the font files ([fonts.md](fonts.md)), `studio:` the pinned Studio commit
  delivery.md  agents.md   one script per video: every top-level .md but README.md
  deck/                    the Slidev deck: one entry per video or a shared slides.md, components/, style.css
  media/<script>/          head.mp4 (DVC), Host.edits.msm, head.words.json, head.faces.json (every script's samples),
                           project.yaml (the Descript link + take: record), the recording's .grade.json / .sync.json
  media/captures/ …        shared media; a script names it from the root, `media/` and the extension optional
  captures/                capture scripts (*.ts) that make media/captures (`studio cap`)
  graphics/                a Remotion kit, when the script has a `KIT` line
  lock/<script>.composition.json   what the script compiled to, rewritten every compile: `git diff lock/` is the review
  notes/                   research, drafts, old scripts
  out/<script>.mp4         the latest render; `studio keep` copies it to a kept version
  .studio/                 the cache (gitignored), below
```

**What a re-render needs is in the project, not the cache.** Word timings and face positions don't come out the same when made again, so each lives beside its video in git (`<video>.words.json`, `<video>.faces.json`, `src/sidecars.ts`), naming the video's hash. Compile restores them into an empty cache and refuses one made from another version of the video. Face positions are the recording's, not a script's: `<video>.faces.json` holds every sample the recording's analysis store has made, for whichever scripts cut it (a talk and a short from it share one file), with the `ranges` sampled when that is not the whole recording. The per-script `<video>.<script>.faces.json` of earlier versions is read into the store once and no longer written; it can be deleted after a compile.

**The pin.** `studio: <commit>` in `studio.yaml` is the Studio the project renders with. When the checkout differs, `bin/studio` runs the command from a checkout of that commit kept in the cache, so a finished project keeps compiling to its `lock/`. `studio upgrade` moves the pin (and compiles); `studio follow` sets `studio: latest` while a project is being worked on; `studio --dev` uses this checkout regardless.

**Takes.** `studio status` prints each take: its Descript cut, the recording, what was done to its picture and sound (the `take:` record), and the last renders, and warns when the files and the record disagree. `studio audio` enhances a take's sound with Auphonic and records it. The examples and fixtures in this repo are projects of the same shape.

A folder with `script.md` and no `studio.yaml` (the older layout) still works: the folder is the project, paths resolve from the script, and its cache is `~/.studio-cache/<path>/out/`.

Everything generated lives in a cache, never beside the sources: for an example in this repo under `~/.studio-cache/<path relative to the repo root>/out/`, for a project of its own in its `.studio/` (below; `getOutDir` in `src/paths.ts`; `STUDIO_CACHE` overrides the root). The input/output boundary is the point: `out/` is regenerable from `script.md`, the source videos and `resources/`, so it is never tracked and `git clean` on examples is safe. Because Remotion only serves files inside its `--public-dir` (the example dir) and `staticFile()` rejects `../` paths, `toPublicPath` creates a hidden `.studio` symlink in the example dir pointing back at the cache dir, and the composition references pre-cut sound, masks, graphics and deck videos through it (and the proxied copy, proxies) (an older visible `out` link is retired on the next compile). The project's own `out/` is for people: every `render` copies the finished `output.mp4` to `<project>/out/<script>.mp4` (`latest.mp4` in the older layout; `publishLatest`, an APFS clone), and kept versions sit beside it. The `shared` links are made only for a script that uses `shared/` or a verb whose component defaults to a shared file.

**Where a project's cache is.** An example or fixture in this repo caches in `~/.studio-cache/<path in the repo>/`, behind the `.studio` link. A project of its own (a `studio.yaml` outside this repo) keeps its cache in itself, in a real `.studio/` folder its `.gitignore` names: `.studio/<script>/out/` per script and `.studio/decks/` for the deck cache (`getProjectCacheDir`). A cache left in `~/.studio-cache` from before is moved in on the first run. Because Remotion lists, watches and (for a render) copies its whole public dir, such a project's public dir is not the project folder but `.studio/public-<script>/`, a folder of links to what a composition can load (`publicDirFor`): the project's top-level entries except the deck source, renders and notes, and that script's cache.

**The deck cache.** A project's captured slide segments and built decks live in its cache's `decks/` folder (`getDeckCacheDir`), shared by the project's scripts and nothing else. Each deck video records the segments and build it is made of beside it (`deck.mp4.used.json`), which is what `studio cache gc` keeps; `studio cache` shows sizes and `studio cache clear` removes the lot. A deck rendered on its own (`just deck`) uses `~/.studio-cache/decks/`.

```
~/.studio-cache/examples/my-video/out/
  source-transcript.json   # Whisper output, source time (from init)
  transcript.json          # composition-time transcript (from sync)
  face-bounds-<video>.json # face samples per VIDEO, written from the recording's analysis store
  analysis/                # one store per recording, <picture hash>/ (§ The analysis store); shared by a
                           # new-layout project's scripts, beside decks/ in its cache
  foreground-<video>.webm, mask-<video>.mp4   # when bg=blur is used
  proxies/                 # 1080p fast-keyframe proxies of the recordings that need one (§ Proxies)
  audio/                   # a cut recording's pre-cut sound, cut-<hash>.wav
  sfx/                     # the sound-effect bus sfx-<hash>.wav, cues.json, the voice's loudness and mono copy (docs/sfx.md)
  deck-<name>/             # a deck track: <name>.mp4, clicks.json, state.json
  composition.json         # planner output (layers, entries, theme); names the recordings
  composition.proxied.json # the same with proxies swapped in, for the commands that read them
  output.mp4               # rendered result (+ output-fast.mp4 for --fast)
  output.built.json        # what output.mp4 was rendered from, and whether from recordings or proxies (for --changed, --range)
  output.partial.mp4       # a render in progress
  .render.lock             # held while a render writes here
  screenshots/             # stills and clips from `motion still` / `motion clip`
~/.studio-cache/<project>/decks/   # built Slidev decks and captured segments, per project (in <project>/.studio/decks for a project of its own)
```

## Renderer structure

Two engines read the same composition. The native one is `evaluate()` (`src/compositor/evaluate.ts`) and `renderer/`: each component the compositor knows (`SUPPORTED`) has a function that lowers its entry to ops, and the shared geometry (frame, PiP, stack, caption layout, easing) lives in pure functions both engines use. [native-renderer-coverage.md](native-renderer-coverage.md) lists what the real compositions use and what the draw list covers.

The Remotion engine, `CompositionRenderer.tsx`, is a generic layer engine. It loops `composition.layers` in z-order, finds active entries at the current time, and wraps each in a Remotion `<Sequence>`. The component registry maps `entry.component` strings to React components. Shared visual components live in `src/renderer/components/`.

### Adding a new visual effect

1. Register the verb in `src/verb-registry.ts` (planning type, layer, payload extraction)
2. Create a React component in `src/renderer/components/` that accepts its props
3. Register the component in `src/renderer/ComponentRegistry.tsx`
4. Add planner logic to emit entries with that component name
5. For the native engine, lower the component to ops in `src/compositor/evaluate.ts` and add it to `SUPPORTED`. Until then a composition that uses it renders with Remotion, with a warning naming it

No compiler changes needed. No renderer orchestrator changes needed. A new kind of op (not a picture, fill or caption) is a change to `src/compositor/types.ts` and `renderer/src/drawlist.rs` together.

## Execution

All commands run via the justfile: `just init`, `just deck`, and everything else under `just motion <subcommand>` (`src/cli.ts`; `just motion` alone prints the full list). The core workflow:

```bash
just init <example> [video.mp4]                  # Whisper + Claude → source-transcript.json + script.md
just motion compile <example>                    # pre-steps + sync + compile + materialize + plan (no render)
just motion render <example>                     # full render → cache out/output.mp4, copied to <example>/out/latest.mp4
just motion render <example> --fast              # half-res → out/output-fast.mp4
just motion render <example> --range 30-40       # re-render 30–40 s and splice into the previous output
just motion render <example> --changed           # re-render only what changed since the last render
just motion preview <example>                    # Remotion Studio, recompiling on script.md changes
just motion still <time> <example>               # single frame PNG (time as seconds or m:ss)
just motion clip <start-end> <example>           # frame range → out/screenshots/clip-<range>.mp4
just motion filmstrip <start> <end> <example>    # thumbnail grid vs reference
just motion compare <time> <example>             # side-by-side vs reference
just motion explain <time> <example>             # show active layers at time
just motion cues <example>                       # list deck cues: time, state, words, on screen
just motion data-pull [example] / data-push <example>   # DVC assets (see assets.md)
```
