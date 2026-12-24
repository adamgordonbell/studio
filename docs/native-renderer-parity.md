# Native renderer parity

The native renderer (`renderer/`) is Studio's default engine, a drop-in for Remotion (`--engine=remotion`): the same
compositions, the same output file, much faster. This page says how close it is, what differs on purpose, and how
that is checked.

## Where it stands

**The bar.** A frame matches when nothing is visibly wrong: the right source frame, every layer and caption
present, the right colour, nothing more than about a pixel out of place. SSIM against a Remotion still is the guide
for finding frames to look at, not a target. Sub-pixel placement and the exact resampling of small pictures are
details of the old engine and are not matched.

**The result.** On sample frames of all 20 locked compositions of the real projects (721 frames, chosen at
switches, PiP moves, overlays, captions and punch-ins), every frame renders, every component on screen is in the
draw list, and no frame shows a wrong frame, a missing layer or a wrong colour. Lossless native frames against
lossless Remotion stills, both at 1080:

| composition | frames | mean SSIM | min SSIM | under 0.98 | lowest frame |
|---|---|---|---|---|---|
| delivery-short/agents-short | 40/40 | 0.9937 | 0.9816 | 0 | f2170: shot pr-title.mp4 6 frames in |
| delivery-short/delivery-short | 40/40 | 0.9946 | 0.9896 | 0 | f253: pip region move end |
| delivery-short/full-short | 40/40 | 0.9944 | 0.9886 | 0 | f406: seam punch-in: last frame before |
| deploy-in-5/pip-test | 28/28 | 0.9942 | 0.9868 | 0 | f161: caption page 6 start |
| deploy-in-5/short | 40/40 | 0.9952 | 0.9900 | 0 | f4325: caption page 18 start |
| deploy-in-5/wide | 20/20 | 0.9934 | 0.9673 | 2 | f9504: jump zoom: middle |
| kubecon-promo/kubecon-promo | 20/20 | 0.9958 | 0.9945 | 0 | f908: evenly spaced |
| mazinaw-race-video/ae | 40/40 | 0.9961 | 0.9909 | 0 | f2: cut: first frame after |
| mazinaw-race-video/mazinaw-race | 40/40 | 0.9958 | 0.9925 | 0 | f5: PiP scale enter middle |
| pulumi-delivery-as-code/agents | 40/40 | 0.9966 | 0.9902 | 0 | f3679: seam in deck.mp4: first frame after |
| pulumi-delivery-as-code/delivery | 40/40 | 0.9963 | 0.9888 | 0 | f11: fade switch end |
| pulumi-delivery-as-code/full | 40/40 | 0.9979 | 0.9938 | 0 | f971: pip region move start |
| pulumi-delivery-as-code/slidev-demo | 40/40 | 0.9959 | 0.9769 | 1 | f2537: pip region move end |
| studio-interview/short | 21/21 | 0.9929 | 0.9904 | 0 | f1594: shot region move end |
| studio-interview/talk | 40/40 | 0.9952 | 0.9894 | 0 | f18340: shot region move start |
| temporal-video/temporal-frame | 32/32 | 0.9947 | 0.9898 | 0 | f6: cut: last frame before |
| what-is/change-failure-rate | 40/40 | 0.9975 | 0.9944 | 0 | f5: PiP scale enter middle |
| what-is/deployment-frequency | 40/40 | 0.9975 | 0.9852 | 0 | f5812: random |
| what-is/lead-time | 40/40 | 0.9966 | 0.9850 | 0 | f2027: jump zoom: middle |
| what-is/mean-time-to-restore | 40/40 | 0.9972 | 0.9924 | 0 | f531: pip region move start |
| **all 20** | 721 | 0.9957 | 0.9673 | 3 | |

For scale: Remotion's own mp4 against its own lossless frames scores 0.989.

**What the lowest frames are.** The lowest frame of every composition, and every frame under 0.985, was looked
at. They are one of three things, none a fault:

- *Sub-pixel placement* (deploy-in-5/wide f9494 and f9504, what-is/lead-time f2027, what-is/deployment-frequency f5812, slidev-demo f2537, the
  frames at the end of a region move or either side of a punch-in). Chrome snaps a box that is laid out with
  left/top/width/height to whole pixels before it scales it; `evaluate()` keeps the fractions. The picture is
  0.4 to 0.8 px from Remotion's. Shifting the native frame by that much takes the error away (mean squared error
  118 to 3 on the jump zoom), so the content is the same.
- *Small pictures of 4K sources* (slidev-demo f2987: a 4K capture at 0.29 of its size). Remotion's is slightly
  sharper on small text. Between 0.5 and 1 the two are equally sharp to three digits.
- *Text edges* (captions: deploy-in-5/pip-test f161, agents-short). Same glyphs, same positions, different
  anti-aliasing at the outline of the stroke.

**Fixed on the way** (each showed up as a low frame first):

| What | Where it showed | Now |
|---|---|---|
| The source frame was picked a millisecond early | Temporal PiP, 16 frames in the first slice | `floor((t + 1 ms) × fps)`, by the file's timestamps |
| An emoji in a caption drew as a box | deploy-in-5/short, 0.956 | falls back to the system's emoji face; 0.990 |
| A 1920 px recording in a 1917.4 px region was a quarter-pixel soft | deploy-in-5/wide, 0.978 | an unscaled picture lands on whole pixels; 0.996 |
| The same for a 4K recording at exactly half size | temporal-frame f8225, 0.981 | 0.994 |
| A `fit=frame` PiP larger than the frame was drawn square | what-is/change-failure-rate f1250, 0.72 | the op carries the box as a clip |

## Full renders

Through the same code path as `motion render --engine=native`, on copies of the projects (nothing is written
into a project):

| Project | Frames | How | Native | Remotion |
|---|---|---|---|---|
| kubecon-promo | 992 | the render call alone | 46 s (22 fps) | 585 s, 12.7 times as long |
| temporal-video `temporal-frame` | 14,981 | `studio render temporal-frame --engine=native`, cold cache | 32 min 39 s in all: 26 min 23 s drawing (9.5 fps), the rest compile, deck capture and hashing | not re-run |
| pulumi-delivery-as-code `full` | 5,299 | `studio render full --engine=native`, cold cache | 13 min 45 s in all: 11 min 6 s drawing (8.0 fps) | not re-run |

The two project renders ran while the machine was shared with other heavy jobs (load average over 100), so their
speeds are a floor; kubecon-promo's 22 fps was measured under the same kind of load.

Both project renders went through every step a Remotion render does: transcript sync, face bounds, edit map and
seam snaps, the deck build and capture, graphics, pre-cut sound, the composition and lock, input hashing, the
render, `out/<script>.mp4`, cache collection and the loudness line. Watched against the delivered videos, the
layouts, PiP moves, slides, graphics, punch-ins and end card are the same. Neither project has captions; the
caption frames were checked in the sample (deploy-in-5, delivery-short).

`--changed` after an edit to one shot of `temporal-frame` re-rendered 359.07 to 368.37 s (516 frames with the
keyframe margins, 69 s) and spliced it by copy; the rest of the file is bit-identical to the first render.
`renderer/tools/native-range-test.sh` checks `--range` and `--changed` against a fresh full render.

The file is what Remotion writes, but for its colour: H.264 High, 30 fps on a 90 kHz timescale, faststart, AAC
48 kHz stereo. Remotion writes full-range `yuvj420p` with BT.601 tags; the native renderer wrote the same until
2026-12 and now writes limited-range `yuv420p` tagged BT.709 (matrix, primaries, transfer), which phones and
players expect. Decoded through their tags, the two give the same colours to within the rounding of the range. On kubecon-promo the sound is sample-aligned with Remotion's (lag 0, correlation
0.9998). Encode against encode, the two renders score SSIM 0.971 (two x264 passes over camera grain); Temporal's
native render against Remotion's existing encode scores 0.989 over 1,800 frames, with no drift.

## Differences from a Remotion render

What a native render does differently, seen from the command line:

| | Remotion | Native |
|---|---|---|
| Output, `out/` layout, `output.built.json` | | the same; the record also says `"engine": "native"` |
| Beside the output while rendering | Remotion's bundle and temp frames | `output.partial.mp4.drawlist.jsonl`, the frames as a draw list |
| Progress line | Remotion's | `rendered n/N frames, x fps`, then the backend used |
| Video bitrate at CRF 14 | 11.4 Mb/s (kubecon-promo) | 9.4 Mb/s: the same x264 settings on slightly different pixels |
| Sound | AAC at 317 kb/s | AAC at about 255 kb/s: ffmpeg's encoder asked for 320k, against Remotion's; same samples, lag 0 |
| A switch of engine on an existing output | | `--changed` and `--range` render in full once, so that one file never mixes two engines |
| Components with no ops | drawn | the render goes to Remotion, naming them; `--engine=native` leaves them out |
| Graphics (`graphics/`), deck capture | Chrome | still Chrome: they are inputs to the composition, made before the render by either engine |

Two things about setup, neither a difference in output:

- A project whose `studio.yaml` pins a Studio commit runs that commit, which has no native engine until the pin
  moves. `STUDIO_DEV=1` (or `studio --dev`) runs the working checkout.
- The binary is built once with `cargo build --release` in `renderer/` (see `renderer/README.md`). When it is
  missing, a render with no `--engine` builds it if cargo is on PATH and otherwise renders with Remotion, saying
  how to build; `--engine=native` fails with that instruction. `STUDIO_RENDER_BIN` points at another build.

The delivered `out/*.mp4` of the older projects are 8-bit limited-range files at about half the bitrate. They were
made by earlier code; a Remotion render today writes full-range `yuvj420p` at CRF 14, and the native engine
limited-range `yuv420p` (BT.709) at CRF 14.

## What is not drawn

`evaluate()` draws every component the 20 locked compositions use. The React-drawn overlays that none of them
uses (cards, panels, title pills, list overlays, confetti and the rest of `src/renderer/components/`) have no ops:
a render whose frames show one goes to Remotion, with a warning naming the components, and `motion render
--engine=native` renders without them and prints which were left out. The header of a draw list names them under `unsupported`.

## The parity harness

`renderer/tools/native-parity.ts` compares a native renderer with Remotion on sample frames of every real project's locked compositions (`~/para/projects/*/lock/*.composition.json`, without the `studio-ex-*` examples). It has four steps, each of which can be run for one composition, one project or all of them. A name is `<project>/<script>`, `<project>-<script>` or `<project>`.

```bash
P=renderer/tools/native-parity.ts
H=~/sandbox/studio-next/heavy.sh    # one heavy job at a time on a shared machine; leave it out on your own

npx tsx $P fixtures                                   # 1. fixtures and sample frames (seconds)
$H npx tsx $P refs                                    # 2. Remotion references (about 1 s a frame)
$H npx tsx $P run --label skc --native \
  '~/sandbox/studio-next/spikes/skia/target/release/skc render --drawlist {drawlist} --public {public} --png {out} --png-frames {frames}'
npx tsx $P report                                     # the summary again, from the JSON files
npx tsx $P list                                       # each composition: fixture, references

npx tsx $P run temporal-video/temporal-frame --label skc --native '…'   # one composition again
```

Everything is written under `~/sandbox/studio-next/parity/` (`STUDIO_PARITY_DIR`). Nothing is written into a project: a fixture links to the project's files, and the script refuses an output folder inside the projects folder (`STUDIO_PROJECTS_DIR`, default `~/para/projects`).

| Path under `parity/` | What |
|---|---|
| `<project>/<script>/composition.json` | the lock file as a full-quality 1080 render reads it |
| `<project>/<script>/public/` | the public dir: links to the project's `media`, `brand`, `shared`… and to the `.studio` cache folders the composition names |
| `<project>/<script>/manifest.json` | the lock file's hash, every file the composition names and whether it is on this machine, what was changed, `status` |
| `<project>/<script>/frames.json` | the sample frames, each with its reasons |
| `<project>/<script>/ref/f<frame>.png`, `timings.json` | Remotion's frames and how long they took |
| `<project>/<script>/native/<label>/` | the draw list handed to the renderer and the frames it wrote |
| `report/<project>-<script>.json` | per frame: SSIM, PSNR, what the draw list draws, what it leaves out, the renderer's error |
| `report/summary.md`, `report/diff/` | the table, and for each composition's worst frames a sheet: Remotion, native, difference × 8 |

### Fixtures

The composition is the lock file. Two things change, both only for an `OUTPUT 4k` script, to get the 1080 compile of it: `renderScale` is dropped, and a `@2x` deck is swapped for its 1080 build when the project has one. Recordings stay the recordings, never their proxies, as in the full-quality `motion render` (`propsFor`, "recording").

A composition that names a file that is not on this machine (DVC media that was not pulled) is marked `skipped` in its manifest, with the paths, and the later steps leave it out. The harness never pulls.

Run `fixtures` again after a lock file changes. The references notice: they are kept with the hash of the composition they were rendered from, and are rendered again when it differs.

### Sample frames

About 20 to 40 per composition (`--max`, default 40), chosen from the composition's data:

- the first and last frame;
- switches on the video layer: start, middle and end of a fade, push or slide; the frames either side of a cut; a layout change; the first frame after a seam (the same recording continuing from another place);
- the PiP: start, middle and end of each entrance and exit, the middle of a move between corner and region, and the start, middle and end of a region the deck moves;
- overlays (`shot`, `overlay`, `deck-over` and the React-drawn ones): the first frame and six frames in;
- captions: each page's first frame and a frame in the middle of a word;
- punch-ins: the frames either side of a seam when the theme has `seamPunch`, jump zooms, a shot's `zoom`;
- five random frames (seeded by the composition's name, so they stay the same).

When more happens than fits, the five rules get equal shares and each kind of event within a rule is sampled across the timeline; a rule with little to show leaves its share to the others. `frames.json` records how many frames each rule proposed and kept. A composition where little happens is filled to 20 with evenly spaced frames.

### References

`refs` renders the sample frames with `renderStill` from this checkout's renderer, lossless PNG, four at a time in one browser, from a bundle it builds once per code change in `parity/.bundle/`. A still is the same picture as the frame of a full render: on `deploy-in-5/pip-test`, 4 of 4 frames checked were identical to `remotion render --sequence --image-format=png`.

Only missing frames are rendered. A new build of the renderer does not throw the references away, since most changes do not move a pixel; the command says the references are from another build, and `--force` renders them again.

### The native command

`--native` is a shell command with four placeholders:

| | |
|---|---|
| `{drawlist}` | a draw-list JSONL (`src/compositor/types.ts`): the header, then one line for each sample frame and no others |
| `{public}` | the fixture's public dir; every `src` in the draw list resolves under it |
| `{out}` | an empty folder; write one PNG per frame, the frame number last in the name (`f00123.png`) |
| `{frames}` | the frame numbers, comma-separated |

A frame the command does not write is tried once more on its own, with a draw list of that one frame, so one unsupported op costs a frame and not the composition. What it printed last on stderr goes in the report as the frame's error.

The draw list comes from `~/sandbox/studio-next/drawlists/<project>-<script>.jsonl` when that dump exists and is of the fixture's composition (same size, no `renderScale`, every file it names in the fixture, every sample frame present). Otherwise the harness calls `evaluate()` from this checkout for the sample frames. `--drawlists <dir>` reads dumps from elsewhere; `--drawlists none` always evaluates. The report says which was used.

### Reading the report

`summary.md` has one row per composition: frames compared, mean and minimum SSIM, mean PSNR, frames under the threshold (`--threshold`, default 0.99), frames not rendered, the components the draw list has no ops for, and the three worst frames linked to their sheets. SSIM and PSNR are ffmpeg's, on RGB (`renderer/tools/native-parity-compare.py`).

For scale: Remotion's own mp4 against its lossless frames scores 0.989 mean, and the reference compositor in `renderer/tools/compositor-validate.py` 0.992 to 0.999 on frames whose every layer is in the draw list.

A low score has one of three causes, and the report separates the first two from the third:

- **The draw list leaves something out.** Each frame lists the components on screen with no op (`notInDrawList`: captions, React-drawn overlays). That is `evaluate()` coverage, not the renderer.
- **The renderer does not draw something the draw list has.** Each frame lists what its ops carry (`features`: border, shadow, blend, blur, alpha, a `kind` other than a picture). The table "By what is on the frame" gives the mean SSIM of the frames with each, so a feature the renderer skips shows as a low row.
- **It draws it differently.** What is left: frame pick, resampling, colour.
