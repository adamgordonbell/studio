# Native renderer parity

The native renderer replaces Remotion only where it draws the same frames. This page is how that is checked.

## The parity harness

`scripts/native-parity.ts` compares a native renderer with Remotion on sample frames of every real project's locked compositions (`~/para/projects/*/lock/*.composition.json`, without the `studio-ex-*` examples). It has four steps, each of which can be run for one composition, one project or all of them. A name is `<project>/<script>`, `<project>-<script>` or `<project>`.

```bash
P=scripts/native-parity.ts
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

`summary.md` has one row per composition: frames compared, mean and minimum SSIM, mean PSNR, frames under the threshold (`--threshold`, default 0.99), frames not rendered, the components the draw list has no ops for, and the three worst frames linked to their sheets. SSIM and PSNR are ffmpeg's, on RGB (`scripts/native-parity-compare.py`).

For scale: Remotion's own mp4 against its lossless frames scores 0.989 mean, and the reference compositor in `scripts/compositor-validate.py` 0.992 to 0.999 on frames whose every layer is in the draw list.

A low score has one of three causes, and the report separates the first two from the third:

- **The draw list leaves something out.** Each frame lists the components on screen with no op (`notInDrawList`: captions, React-drawn overlays). That is `evaluate()` coverage, not the renderer.
- **The renderer does not draw something the draw list has.** Each frame lists what its ops carry (`features`: border, shadow, blend, blur, alpha, a `kind` other than a picture). The table "By what is on the frame" gives the mean SSIM of the frames with each, so a feature the renderer skips shows as a low row.
- **It draws it differently.** What is left: frame pick, resampling, colour.
