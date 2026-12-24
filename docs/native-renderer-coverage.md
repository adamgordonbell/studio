# Native renderer coverage

What the draw-list evaluator (`src/compositor/`) covers of what the real projects use, and how each variant
compares with Remotion. The evaluator turns a lock composition and a time into a flat list of draw ops
(`evaluate(composition, tMs)`, `src/compositor/types.ts`); a native renderer that draws those ops replaces
Remotion for a composition when every feature the composition uses is at least "covered" here.

Status:

- **validated**: the evaluator emits it, and frames of real compositions that show it were composited from the draw
  list by the crude reference compositor (`renderer/tools/compositor-validate.py`) and compared with Remotion's still of
  the same frame.
- **covered**: the evaluator emits it and unit tests pin the geometry (`tests/compositor-geometry.test.ts`,
  `tests/compositor-evaluate.test.ts`), but no Remotion frame was compared: either no real composition uses it, or
  the crude compositor cannot draw it (captions: it has no text).
- **not yet**: counted in the draw-list header's `unsupported`.

## Regenerating

```bash
# the inventory tables below (reads ~/para/projects/*/lock/*.composition.json, read only)
npx tsx renderer/tools/compositor-inventory.ts --out docs/native-renderer-coverage.md

# the validation: Remotion stills, draw lists and SSIM for the frames in renderer/tools/compositor-eval-plan.json,
# everything under ~/sandbox/studio-next/eval (nothing is written into a project)
npx tsx renderer/tools/compositor-eval.ts renderer/tools/compositor-eval-plan.json

# a composition's whole draw list
npx tsx src/compositor/cli.ts <lock>.composition.json --public-dir <project> --out <file>.jsonl
```

The status column comes from `renderer/tools/compositor-coverage.json`, kept by hand.

## Inventory

Every lock composition under `~/para/projects` except the `studio-ex-*` examples. A count is entries unless the
row says otherwise.

<!-- inventory:start -->
| Feature | Count | Compositions | Status | Note |
|---|---|---|---|---|
| frame: 1080×1920 | 6 compositions | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/pip-test, deploy-in-5/short, studio-interview/short | validated |  |
| frame: 1920×1080 | 14 compositions | deploy-in-5/wide, kubecon-promo/kubecon-promo, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, studio-interview/talk, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| frame: renderScale 2 | 2 compositions | kubecon-promo/kubecon-promo, temporal-video/temporal-frame | covered | ops are in layout px; the renderer multiplies. Compared at layout size (scale 1) here; the 4K slice is in fixtures/README |
| theme: font Inter | 7 compositions | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo | covered | only captions draw type, and they use the bundled Montserrat whatever the theme says |
| theme: font Montserrat | 13 compositions | deploy-in-5/pip-test, deploy-in-5/short, deploy-in-5/wide, kubecon-promo/kubecon-promo, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, studio-interview/short, studio-interview/talk, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | covered | only captions draw type, and they use the bundled Montserrat whatever the theme says |
| video: camera preset slowZoom | 40 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/wide, kubecon-promo/kubecon-promo, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated | a preset moves nothing by itself: zoom and origin do |
| video: camera preset static | 69 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/wide, kubecon-promo/kubecon-promo, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated | a preset moves nothing by itself: zoom and origin do |
| video: camera zoom + origin (static punch-in) | 6 | kubecon-promo/kubecon-promo, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame | validated |  |
| video: coverFrac (recording wider than the frame, face-centred) | 3 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | validated |  |
| video: grade | 4 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, temporal-video/temporal-frame | validated |  |
| video: layout full | 138 | all 20 | validated |  |
| video: layout split (side) | 0 | none | covered (unused) | unit-tested; no real composition uses it |
| video: layout stack (top/bottom) | 0 | none | covered (unused) | unit-tested; no real composition uses it |
| video: negative source start (leadIn) | 3 | studio-interview/short, what-is/change-failure-rate, what-is/deployment-frequency | covered | srcTimeMs clamps at 0, as the <Video> tag does before its first frame |
| video: seam punch (theme.seamPunch, seams in the entry) | 26 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo | validated |  |
| video: source runs (one tag each; a cut between them) | 60 runs | all 20 | validated |  |
| video: switch cut | 13 switches | deploy-in-5/pip-test, kubecon-promo/kubecon-promo, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame | validated |  |
| video: switch fade | 22 switches | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/slidev-demo, studio-interview/talk | validated |  |
| video: switch push | 0 | none | covered (unused) | unit-tested; validated on the Temporal fixture's synthetic slices only |
| video: switch slide | 0 | none | covered (unused) | unit-tested; validated on the Temporal fixture's synthetic slices only |
| video: switch stamped but no room for it (drawn as a cut) | 5 switches | pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, studio-interview/short | validated |  |
| video: zoom segment breathe (cosine) | 114 segments | all 20 | validated |  |
| video: zoom segment breathe (push) | 35 segments | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, kubecon-promo/kubecon-promo, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| video: zoom segment jump | 2 segments | deploy-in-5/wide | validated |  |
| video: zoom segment jump (hold + release) | 12 segments | what-is/change-failure-rate, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| video: zoom yields to the camera's region (pipRegionKeys) | 87 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/short, deploy-in-5/wide, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: corner bl, shape circle (border + shadow) | 3 | pulumi-delivery-as-code/agents | validated |  |
| pip: corner br, shape circle (border + shadow) | 24 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: corner glide (moveFrom a region) | 6 | deploy-in-5/short, pulumi-delivery-as-code/agents | validated |  |
| pip: corner glide (moveFrom another corner) | 4 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: corner tl | 0 | none | covered (unused) | unit-tested |
| pip: corner tr, shape circle (border + shadow) | 2 | pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: corner tr, shape wide (border + shadow) | 6 | deploy-in-5/pip-test, deploy-in-5/short | validated |  |
| pip: corner with theme.pipZoom (zoomed face crop) | 29 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: enter fade | 0 | none | covered (unused) | unit-tested |
| pip: enter scale | 18 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/pip-test, deploy-in-5/short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: enter slide | 0 | none | covered (unused) | unit-tested |
| pip: exit scale | 4 | deploy-in-5/pip-test, deploy-in-5/short, pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: grade | 180 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, temporal-video/temporal-frame | validated |  |
| pip: in a deck region | 318 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/short, deploy-in-5/wide, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: region blur (b, content blur) | 12 | what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: region fills the frame | 61 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: region fit=frame (a window on the full-frame video) | 1 | what-is/change-failure-rate | validated |  |
| pip: region leaves the screen inside the entry (box null) | 42 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/wide, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: region moves or reshapes (motion blur by edge speed) | 122 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: region opacity < 1 (fades with the slide) | 41 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: region radius in % (elliptical) | 130 | deploy-in-5/short, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate | validated |  |
| pip: region radius in px | 53 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/slidev-demo, what-is/deployment-frequency | validated |  |
| pip: region with theme.pipZoom (zoomed face crop) | 113 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: seam punch | 142 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo | validated |  |
| pip: source time ≠ composition time (cut recording) | 308 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/pip-test, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame | validated |  |
| pip: zoom verb breathe | 298 segments | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/short, deploy-in-5/wide, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: zoom verb breathe (push) | 37 segments | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| pip: zoom verb jump | 14 segments | deploy-in-5/wide, what-is/change-failure-rate, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| shot: a slide's <Clip> region | 49 | mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| shot: fadeInMs (crossfade with a settle) | 13 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| shot: focus (object-position) | 34 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, studio-interview/short, studio-interview/talk | validated |  |
| shot: focus keys (slides between positions) | 6 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | validated |  |
| shot: holds its last frame past the clip's end | 51 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, what-is/change-failure-rate, what-is/deployment-frequency | validated |  |
| shot: in a deck region | 111 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/wide, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk | validated |  |
| shot: loop | 39 | what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| shot: pos center / left / right / pip-* | 0 | none | covered (unused) | unit-tested |
| shot: pos full | 24 | deploy-in-5/short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| shot: region blend screen | 39 | what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| shot: region fills the frame | 46 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, studio-interview/short, studio-interview/talk | validated |  |
| shot: region leaves the screen inside the entry (box null) | 63 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/slidev-demo, studio-interview/talk, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| shot: region moves or reshapes (motion blur by edge speed) | 38 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk | validated |  |
| shot: region opacity < 1 (fades with the slide) | 75 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/slidev-demo, studio-interview/talk, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| shot: region radius in px | 11 | pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk | validated |  |
| shot: slide in | 2 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| shot: slide out | 2 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| shot: synced clock (held frames, <Freeze>) | 19 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk | validated |  |
| shot: zoom + origin (push-in) | 10 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full | validated |  |
| shot: zoom=auto (screen-zoom view keys) | 7 | pulumi-delivery-as-code/slidev-demo | validated |  |
| deck-over | 24 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/short, deploy-in-5/wide, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk, temporal-video/temporal-frame, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | validated |  |
| deck-over: fade in | 14 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk | validated |  |
| deck-over: fade out | 9 | deploy-in-5/short, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/slidev-demo | validated |  |
| overlay: pos full | 13 | pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full | validated |  |
| overlay: pos other than full | 0 | none | covered (unused) | unit-tested |
| overlay: with a host claim (planner data; the renderer ignores it) | 3 | pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full | validated | nothing to draw: the claim is the planner's |
| caption: badge image | 2 tokens | deploy-in-5/short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: code token (monospace pill) | 6 tokens | deploy-in-5/short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: displayText rewrite | 15 tokens | deploy-in-5/short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: emphasis token (scale bump + underline) | 498 tokens | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/pip-test, deploy-in-5/short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: hidden token (displayText empty) | 14 tokens | deploy-in-5/short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: in a deck region | 3 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: pages | 826 pages | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/pip-test, deploy-in-5/short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: plate dark | 3 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: plate light | 0 | none | covered (unused) | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: size | 3 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: style clean | 0 | none | covered (unused) | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: style subtitle | 7 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: style tiktok | 4 | deploy-in-5/pip-test, deploy-in-5/short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: width | 3 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| caption: y | 3 | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short | covered | one caption op per visible page; drawing is the renderer's (not composited by the crude validator). Remotion stills with captions are in eval/ref-captions |
| stack: image stack (rotated cards, spring entrances) | 1 | deploy-in-5/pip-test | validated |  |
| stack: images | 7 images | deploy-in-5/pip-test | validated |  |
| audio: mono (−3 dB) | 220 tracks | delivery-short/agents-short, delivery-short/delivery-short, delivery-short/full-short, deploy-in-5/pip-test, deploy-in-5/short, deploy-in-5/wide, pulumi-delivery-as-code/agents, pulumi-delivery-as-code/delivery, pulumi-delivery-as-code/full, pulumi-delivery-as-code/slidev-demo, studio-interview/short, studio-interview/talk, what-is/change-failure-rate, what-is/deployment-frequency, what-is/lead-time, what-is/mean-time-to-restore | covered | tracks in the header (src, in/out, gain, mono); mixing is the renderer's |
| audio: stereo | 4 tracks | kubecon-promo/kubecon-promo, mazinaw-race-video/ae, mazinaw-race-video/mazinaw-race, temporal-video/temporal-frame | covered | tracks in the header (src, in/out, gain, mono); mixing is the renderer's |
| mask | 0 | none | not yet (unused) | no real composition uses it; counted in the header's `unsupported` |
<!-- inventory:end -->

### Media

<!-- media:start -->
| Composition | Sources | Missing locally |
|---|---|---|
| delivery-short/agents-short | 14 | none |
| delivery-short/delivery-short | 18 | none |
| delivery-short/full-short | 19 | none |
| deploy-in-5/pip-test | 10 | none |
| deploy-in-5/short | 5 | none |
| deploy-in-5/wide | 5 | none |
| kubecon-promo/kubecon-promo | 2 | none |
| mazinaw-race-video/ae | 6 | none |
| mazinaw-race-video/mazinaw-race | 6 | none |
| pulumi-delivery-as-code/agents | 24 | none |
| pulumi-delivery-as-code/delivery | 32 | none |
| pulumi-delivery-as-code/full | 44 | none |
| pulumi-delivery-as-code/slidev-demo | 19 | none |
| studio-interview/short | 5 | none |
| studio-interview/talk | 4 | none |
| temporal-video/temporal-frame | 4 | none |
| what-is/change-failure-rate | 11 | none |
| what-is/deployment-frequency | 9 | none |
| what-is/lead-time | 7 | none |
| what-is/mean-time-to-restore | 7 | none |
<!-- media:end -->

## Where the geometry lives

The React components and the evaluator import the same pure functions, so there is one statement of each layout.

| Module | What | Used by |
|---|---|---|
| `src/compositor/video-geometry.ts` | `fullFrameCamera`: the full-frame camera's scale, origin and face-centring | `ContinuousVideo.tsx`, `evaluate.ts` |
| `src/compositor/pip-geometry.ts` | corner and region boxes, `pipMotionAt` (entrance, exit, corner glide, velocity for the blur), `pipSize`, `pipZoomFor`, `regionBlur`, border and shadow | `PipLayer.tsx`, `evaluate.ts` |
| `src/compositor/shot-geometry.ts` | `shotClock` (1x, synced freeze frames, held last frame, loop), `shotFocus`, `shotZoomScale`, `shotFade`, `shotSlideX` | `ComponentRegistry.tsx` (`Shot`), `evaluate.ts` |
| `src/compositor/stack-geometry.ts` | the image stack's seeded card layout, reveal frames, spring entrance | `ImageStack.tsx`, `evaluate.ts` |
| `src/compositor/caption.ts` | caption styles, plates, placement, page window, entrance, colours, token state | `CaptionPhrase.tsx`, `evaluate.ts` |
| `src/compositor/spring.ts`, `transition.ts` | Remotion's `spring()` and `measureSpring()` as pure functions (equal to 12 places in the tests); the overlays' enter/exit | `renderer/utils.ts`, the above |

## Ops added for this

All documented in `src/compositor/types.ts`.

- **`caption`** (one per visible page per frame): the page's tokens with text, colour, state
  (upcoming / active / past), timing, emphasis scale and underline, code and badge flags; the fit rule
  (`longestWord`, `maxWidth`, `maxFontSize`, measured at weight 400); font family, weight and file; line height,
  stroke ratio, text shadow, plate; the box to centre in; the entrance state on this frame (`opacity`, `scale`,
  `translateY`, `pageFrame`). The renderer shapes, wraps and paints; the doc comment on `CaptionOp` says exactly how
  the browser lays the page out.
- **`fill`**: a rounded rect in a colour (the stack's backdrop and cards).
- **`still`** on a picture: the source is an image (the stack's pictures, a caption's badge), listed in the
  header's sources with `still: true`.
- **`rotation`**, **`clip`** (a second rounded clip in the op's unrotated space), **`layers`** (nested opacity
  groups, saveLayer-style: the stack fades as a whole while a card inside it fades in).
- **`border`** and **`shadow`** have a stated meaning now: `dst` is the padding box, the border is a ring outside
  it, the shadow is cast by the border box and painted only outside it (as CSS does).

## Validation

Frames of real compositions, 2 to 4 per variant where the projects have that many distinct uses. Remotion's still
is rendered from this branch's renderer at layout size (scale 1), with the caption layers taken out of the props
(the crude compositor has no text, so both sides are caption-free; the same frames with captions are kept in
`~/sandbox/studio-next/eval/ref-captions/` for the caption renderer to compare against). The bar is SSIM ≥ 0.98 on
frames where nothing is moving; "moving" frames (motion blur, a fade or entrance in progress) are reported, not
held to it.

Where the parity harness already had a still of a frame, that is the reference instead of a new render (marked
"harness ref"): the renderer before the refactor, captions in, so those frames score a little lower wherever a
caption sits on the picture. 37 planned frames have neither kind of reference and are not scored (their stills
were never rendered once new Remotion renders were to be avoided); every variant they cover has other frames in
the table. `renderer/tools/compositor-eval-plan.json` lists them.

<!-- validation:start -->
167 frames scored across 20 compositions (106 against caption-stripped stills of the real lock, 61 against the parity harness's references, which have the captions in): 119 non-moving (min SSIM 0.9664, median 0.9953, 8 under 0.98, listed below the table) and 48 moving (min 0.9873).

| Variant | Frames (compositions) | Non-moving: min SSIM | median | Moving: min SSIM | Lowest frame |
|---|---|---|---|---|---|
| caption frames (compared without the captions) | 5 (4) | 0.9898 | 0.9966 | – | deploy-in-5/pip-test 111 |
| deck-over: fade in / out | 4 (3) | – | – | 0.9932 | pulumi-delivery-as-code/agents 15 |
| overlay: pos full (alpha clip) | 5 (3) | 0.9930 | 0.9951 | – | pulumi-delivery-as-code/delivery 13 (harness ref) |
| pip: corner bl, circle, pipZoom | 1 (1) | 0.9977 | 0.9977 | – | pulumi-delivery-as-code/agents 2856 |
| pip: corner br, circle, pipZoom | 2 (2) | 0.9922 | 0.9951 | – | pulumi-delivery-as-code/agents 1890 |
| pip: corner enter / exit scale | 8 (2) | – | – | 0.9925 | deploy-in-5/pip-test 237 |
| pip: corner glide (moveFrom) | 6 (3) | – | – | 0.9958 | deploy-in-5/short 957 |
| pip: corner tr, circle, pipZoom | 1 (1) | 0.9966 | 0.9966 | – | pulumi-delivery-as-code/slidev-demo 1569 |
| pip: corner tr, wide (border + shadow) | 2 (2) | 0.9898 | 0.9942 | – | deploy-in-5/pip-test 120 |
| pip: region blur (content blur) | 5 (3) | 0.9968 | 0.9968 | 0.9931 | what-is/change-failure-rate 460 |
| pip: region enter scale | 1 (1) | – | – | 0.9939 | delivery-short/agents-short 9 |
| pip: region fills the frame | 7 (3) | 0.9781 | 0.9862 | – | mazinaw-race-video/mazinaw-race 2228 (harness ref) |
| pip: region fit=frame (window on the full-frame video) | 2 (1) | 0.9974 | 0.9974 | 0.9979 | what-is/change-failure-rate 1250 |
| pip: region moving (motion blur) | 5 (4) | – | – | 0.9923 | temporal-video/temporal-frame 9287 (harness ref) |
| pip: region opacity < 1 | 1 (1) | – | – | 0.9922 | delivery-short/agents-short 3873 |
| pip: region, no radius | 4 (3) | 0.9963 | 0.9964 | – | what-is/change-failure-rate 7428 |
| pip: region, radius % (Temporal) | 1 (1) | 0.9924 | 0.9924 | – | temporal-video/temporal-frame 7851 (harness ref) |
| pip: region, radius %, pipZoom + seam punch | 6 (2) | 0.9711 | 0.9958 | – | pulumi-delivery-as-code/delivery 693 (harness ref) |
| pip: region, radius px | 3 (1) | 0.9918 | 0.9939 | – | what-is/deployment-frequency 6825 (harness ref) |
| pip: region, radius px, pipZoom + seam punch | 4 (2) | 0.9726 | 0.9844 | – | delivery-short/full-short 3274 (harness ref) |
| pip: zoom verb breathe (push) in a region | 1 (1) | 0.9956 | 0.9956 | – | what-is/change-failure-rate 2700 |
| pip: zoom verb breathe in a region | 1 (1) | 0.9977 | 0.9977 | – | deploy-in-5/wide 4200 |
| pip: zoom verb jump in a region | 12 (4) | 0.9664 | 0.9864 | – | deploy-in-5/wide 9504 (harness ref) |
| shot: <Clip> region, blend screen, loop | 8 (4) | 0.9965 | 0.9979 | – | what-is/change-failure-rate 6567 |
| shot: <Clip> region, no blend | 5 (2) | 0.9771 | 0.9871 | 0.9875 | mazinaw-race-video/mazinaw-race 1547 (harness ref) |
| shot: fadeInMs crossfade | 1 (1) | – | – | 0.9948 | pulumi-delivery-as-code/agents 2673 |
| shot: focus (object-position) in a region | 1 (1) | 0.9948 | 0.9948 | – | delivery-short/agents-short 576 |
| shot: focus keys, arrived + zoom | 1 (1) | 0.9962 | 0.9962 | – | delivery-short/agents-short 2400 |
| shot: focus keys, before / after | 2 (1) | 0.9943 | 0.9946 | – | delivery-short/delivery-short 3200 |
| shot: focus keys, sliding | 2 (2) | – | – | 0.9873 | delivery-short/agents-short 2202 |
| shot: freeze frame past the composition's end (clamped) | 1 (1) | 0.9935 | 0.9935 | – | studio-interview/talk 19278 |
| shot: holds its last frame | 1 (1) | 0.9986 | 0.9986 | – | pulumi-delivery-as-code/agents 430 |
| shot: in a deck region | 5 (5) | 0.9960 | 0.9970 | – | pulumi-delivery-as-code/slidev-demo 3336 |
| shot: interview regions (synced clock, focus, radius px) | 9 (2) | 0.9854 | 0.9917 | 0.9907 | studio-interview/short 386 (harness ref) |
| shot: pos full | 3 (3) | 0.9943 | 0.9972 | – | pulumi-delivery-as-code/agents 1953 |
| shot: slide in / out | 2 (2) | – | – | 0.9967 | pulumi-delivery-as-code/slidev-demo 1557 |
| shot: slide in / out (at rest) | 2 (2) | 0.9975 | 0.9975 | – | pulumi-delivery-as-code/slidev-demo 1602 |
| shot: synced clock (held frames) | 2 (2) | 0.9955 | 0.9961 | – | delivery-short/agents-short 1400 |
| shot: synced clock + zoom/origin push-in | 5 (5) | 0.9883 | 0.9971 | – | delivery-short/full-short 4407 (harness ref) |
| shot: zoom/origin push-in, moving | 1 (1) | – | – | 0.9928 | delivery-short/agents-short 2178 |
| shot: zoom=auto view keys in a region (radius px) | 3 (1) | 0.9867 | 0.9883 | 0.9891 | pulumi-delivery-as-code/slidev-demo 2910 |
| stack: card entrance | 2 (1) | – | – | 0.9954 | deploy-in-5/pip-test 30 |
| stack: cards at rest | 2 (1) | 0.9930 | 0.9952 | – | deploy-in-5/pip-test 99 |
| video: camera zoom + origin | 4 (3) | 0.9812 | 0.9927 | – | temporal-video/temporal-frame 8225 (harness ref) |
| video: coverFrac + grade (vertical frame) | 3 (2) | 0.9938 | 0.9946 | – | delivery-short/agents-short 6 |
| video: full-frame head, zoom breathe (cosine) | 1 (1) | 0.9945 | 0.9945 | – | kubecon-promo/kubecon-promo 700 |
| video: full-frame head, zoom breathe (push) | 2 (1) | 0.9942 | 0.9943 | – | kubecon-promo/kubecon-promo 300 |
| video: seam punch on a full-frame head | 3 (2) | 0.9953 | 0.9954 | – | pulumi-delivery-as-code/agents 2500 |
| video: switch fade | 5 (5) | – | – | 0.9885 | delivery-short/agents-short 12 |
| video: zoom breathe (cosine) | 1 (1) | 0.9961 | 0.9961 | – | deploy-in-5/wide 11877 |
| video: zoom breathe (push) | 1 (1) | 0.9982 | 0.9982 | – | what-is/lead-time 1000 |
| video: zoom jump (hold + release) | 2 (1) | 0.9983 | 0.9986 | – | what-is/change-failure-rate 870 |

Non-moving frames under 0.98:

- deploy-in-5/wide 9504 (pip: zoom verb jump in a region): 0.9664
- deploy-in-5/wide 9494 (pip: zoom verb jump in a region): 0.9679
- pulumi-delivery-as-code/delivery 693 (pip: region, radius %, pipZoom + seam punch): 0.9711
- delivery-short/full-short 3274 (pip: region, radius px, pipZoom + seam punch): 0.9726, caption in the reference
- mazinaw-race-video/mazinaw-race 1547 (shot: <Clip> region, no blend): 0.9771, subtitle caption in the reference
- mazinaw-race-video/mazinaw-race 2228 (pip: region fills the frame): 0.9781, subtitle caption in the reference
- mazinaw-race-video/mazinaw-race 526 (pip: region fills the frame): 0.9797, subtitle caption in the reference
- deploy-in-5/wide 3314 (pip: zoom verb jump in a region): 0.9798
<!-- validation:end -->

## The React components after the refactor

Moving the geometry into `src/compositor/` must not change what Remotion draws. Checked three ways, all with
stills at layout size:

- 28 frames across 13 compositions rendered from the refactored renderer and compared with the harness's
  references (rendered from the renderer before the refactor), captions in: 25 are byte-identical PNGs. They cover
  tiktok and subtitle captions, the image stack, corner and region PiPs entering, leaving, gliding and blurred,
  shots in regions with focus keys and push-ins, the fade switch and the slide.
- The 3 that differ are not the refactor. `pulumi-delivery-as-code/agents` 2973 differs in 259 pixels on the
  PiP's rim (PSNR 76 dB); a bundle built from the commit before the refactor and the refactored bundle, rendered
  side by side, give byte-identical PNGs for it and for 3 more frames. The two `temporal-video` frames differ
  because the harness swaps the 4K deck for the 1080 one.
- 8 frames of the Temporal fixture (slices A, B and C) against the original references from `9f472272`: all
  byte-identical.

## Gaps

Known sub-pixel position differences, intentional. Chrome paints on whole pixels: it rounds a box's clip and
the rect an object-fit picture covers, edge by edge, and an element with a scale of its own is rounded in its
local space before the scale. The draw list states the fractional CSS geometry instead, so a PiP or a shot in a
region whose box is not on whole pixels sits 0.3 to 0.8 px from where Remotion puts it. That is an implementation
detail of the old engine and is not reproduced. Where it shows in the numbers:

- `deploy-in-5/wide`, the region PiP under its jump zoom (frames 3301 to 3327 and 9494 to 9514): the picture is
  0.8 px left of the draw list's, on screen text, so those frames score SSIM 0.966 to 0.980 (PSNR about 29 dB)
  where their neighbours score 0.996. The same PiP unzoomed is 0.3 px right.
- `what-is/lead-time` under its jump zooms (frames 129 to 381, 1908 to 2130): about 0.4 px, on a face; SSIM stays
  above 0.988.
- Regions a fraction of a pixel off the frame's edge in `delivery-short/*` and `pulumi-delivery-as-code/slidev-demo`
  (the builder measured shifts of 0.375 to 0.5 px on its own frames).

Follow-ups, not started:

- `pulumi-delivery-as-code/delivery` 693 (a region PiP on a seam punch) scores 0.971 against the harness
  reference with no caption to explain it: the face differs along its edges and at the mouth, which looks like a
  neighbouring source frame or the punch's scale. Not investigated (no timing work in this round).
- `delivery-short/agents-short` 397, the middle of a region move, has no clean shift against the builder's frame;
  possibly timing. Not investigated.
- The 37 unscored plan frames above.

Captions:

- The crude compositor has no text, so no caption frame is scored here. The caption op is unit-tested against the
  component's own functions, and the Remotion stills with captions are kept for the caption renderer.
- The component eases a token's colour, scale and underline with a CSS transition (80 or 100 ms). A headless
  render catches it at an arbitrary point, so the op states the finished state and gives `transitionMs`.
- Captions are set in the bundled Montserrat whatever the theme's font is, and the fit is measured at weight 400
  (fitText is not told the style's weight). The op says both.
- A code token's font is a CSS stack with nothing bundled (`codeFontFamily`): it depends on the machine.
- `displayText` can hold emoji; Montserrat has none, so a renderer needs a colour-emoji fallback.
- On the frame a page starts, the page before it is still up. With the pop entrance both show for that frame.

Not exercised by any real composition (unit-tested only): the side split and top/bottom stack layouts, push and
slide switches (validated earlier on synthetic slices of the Temporal fixture), PiP fade and slide entrances, the
top-left corner, shots at `center`/`left`/`right`/`pip-*`, overlays anywhere but `full`, the `clean` caption
style and the light plate, and a live shot (one sync point, no clip length), which is trimmed rather than frozen.
`mask` is not drawn at all.

Other things a renderer should know:

- A synced shot is a freeze frame, and Remotion clamps the timeline to the composition's last frame: a freeze
  frame that would land past it shows the frame that reaches the end. `studio-interview/talk` ends that way
  (frames 19276 to 19280), and the evaluator does the same.
- `renderScale` 2 compositions (`kubecon-promo`, `temporal-video`) are compared at layout size. The ops are in
  layout px and the renderer multiplies.
- The harness references for `temporal-video` swap the 4K deck for the 1080 one, so a still of the real lock
  differs from them in the deck's resampling (SSIM 0.994) with the same geometry.
- Audio is tracks in the header; nothing here checks a mix.
- Motion-blurred frames are held to no bar: the blur is a Gaussian by speed in both engines, and the crude
  compositor scores them between 0.987 and 0.999.
