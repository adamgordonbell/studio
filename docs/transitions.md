# Transitions: PiP and camera switches

How camera switches (`> active …`) and the PiP animate, including the whip and zoom-blur switches ([§ Whip and
zoom](#whip-and-zoom)). Notation — `> switch <type> [ms] [pip=<type>] [blur=off]`, `anim=` and `pip-anim=` on `> active` — is in [msm-spec § Camera switches](msm-spec.md#camera-switches-active-and-switch); this doc covers the behaviour behind it and the reasons for it.

## Where it lives

- Overlays own their transitions (`useTransition` in `src/renderer/utils.ts`: `fade`, `slide-*`, `scale`, `none`). The script overrides only by exception: `img anim=`, `title-card fade=`.
- Camera switches: `ContinuousVideo` swaps `src` inside one `<Video>` run; for a non-cut switch it draws the incoming source as a second layer over the switch window. The planner (`src/planner/video.ts`, `plan-composition.ts`) stamps each video entry whose `src` differs from the previous one with `enter: { type, durationMs, dir }` — from the per-cut `anim=`, else the standing `> switch`, else `cut`.
- The PiP (`PipLayer.tsx`): entries stay one per video entry (so the crop keeps following each segment's face); `enter`/`exit` are stamped only on the first and last entry of a run of continuous PiP (`emitPipEntries` in `plan-composition.ts`).
- `docs/composition-model-v2.md` describes the shape: a component has a default, and an entry prop `{ enter: { type, durationMs } }` overrides it.
- Motion blur: `src/renderer/motion-blur.tsx` (see [Design notes](#design-notes)).

## Behaviour

- **Timing.** A switch transition is centred on the cut: it runs from `cut − ms/2` to `cut + ms/2`. The cut stays on its anchor word.
- **Decks.** A deck change the deck opens on already fires `DECK_SETTLE_MS` (800 ms) before the cut (`src/deck/materialize.ts`), so a centred transition of up to about 1 s lands on a settled slide. If a transition longer than about 1.2 s is allowed, `DECK_SETTLE_MS` must grow with it.
- **The PiP animates only at real appearances and disappearances.** It appears after a stretch with no PiP, and disappears before one. An entry boundary where the PiP carries on (a layout change, a split) must not re-trigger it. A PiP suppressed by a list or panel animates out and back in. The PiP's exit ends at the cut, not at `cut + ms/2`, so during a non-cut switch away from a PiP shot it scales out while the switch runs.
- **Split layouts.** A switch into or out of a split layout still uses the split's own 15-frame ease. The switch transition applies to the source change only.
- **Types.** `cut` shows the incoming shot at the cut. `fade` crossfades. `push` moves both shots together, with the new one pushing the old one out. `slide` brings the new shot in over the old one, which stays put. `whip` and `zoom` smear the cut with sub-frame motion blur ([§ Whip and zoom](#whip-and-zoom)).
- **Direction.** `dir` on `anim=push-<dir>` / `slide-<dir>` is the direction the incoming shot moves (Keynote convention). A bare `push` or `slide` picks it automatically: away from the host (the first `VIDEO`) = `left` (enters from the right), back = `right`, so going in and coming back mirror each other.
- **Edits.** With `cuts=`/`edits=` the frames before a keep were cut, so the incoming half of a transition is shortened to the handle available inside the keep rather than showing them (`stampSwitchHandles` in `src/pipeline.ts`).

## Whip and zoom

```
> // every switch after this whips (270 ms, a bare whip picks its direction as push does)
> switch whip
> // this cut only: whip upward
> active broll anim=whip-up
> // this cut only: zoom-blur punch through to the slides
> active slides anim=zoom:320
> // a stronger flash; flash=off for none
> switch zoom flash=0.4
```

A whip is a fast pan between two shots; a zoom flies into the outgoing shot and out of the incoming one. Neither
moves one shot across the other the way `push` does. The outgoing shot speeds up toward the cut (a whip slides 12%
of the frame in its direction, a zoom grows to 1.45× about the face), the cut lands in a crossfade an eighth of
the window long (about one frame: wider, the outgoing face showed as a ghost over a dark incoming slide), and the incoming shot arrives already moving and settles (a whip from 12% behind, a zoom from 1.3×).
Every frame of the window is heavily motion-blurred, and a brief lift toward white peaks early in it.

### What the references do

Measured frame by frame in the catalog's clips (`~/sandbox/studio-next/reference/catalog/clips/`, R16 #33):

|                     | NetworkChuck whip (`30.mp4`, 4.57 s)                                                              | NetworkChuck whip (`34.mp4`, 3.87 s) | NetworkChuck slide-in (`33w.mp4`)          | Veritasium insert (`43.mp4`)        |
| ------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------ | ----------------------------------- |
| fps, frames blurred | 29.97, 8 frames (267 ms)                                                                          | 29.97, 4+ (the clip ends mid-whip)   | 29.97, 7 frames moving + 5 settling        | 23.98, 17 frames                    |
| blur direction      | horizontal (x/y gradient energy 0.10–0.26, from 1.12 still)                                       | horizontal (0.07–0.29)               | horizontal (0.67–0.79)                     | radial and rotational, out of black |
| blur length         | about 20–25% of the width at its peak                                                             | the same                             | about 10%                                  | —                                   |
| where the cut falls | after frame 2 of 8                                                                                | after frame 2                        | —                                          | —                                   |
| brightness          | luma 38 → 102, **152**, 120, 106, 91, 74, 58, 40 (+300% at frame 2: a wash toward grey)           | 62 → 118, **159**                    | none                                       | rises from black                    |
| easing              | blur at full strength from the first frame, sharpest drop in the last two                         |                                      | decelerating slide, then a defocus settle  |                                     |
| sound               | no whoosh: the whip sits in a gap in the speech (energy drops ~15 dB); faint high-band ticks only | no transient at the whip             | +10 dB onset 0.13 s after the slide starts |                                     |

The catalog has no plain zoom-blur instance; the zoom here follows R16's sketch (radial blur about the face,
pairing with the existing punch-ins) with the whip's timing.

### How it is drawn

- **Plan.** `whip` and `zoom` are switch types like `push`: the planner stamps
  `enter: { type, durationMs, dir, flash }` on the incoming entry (`resolveSwitchEnter` in
  `src/planner/video.ts`). The window is centred on the cut, as for every switch. Under `cuts=`/`edits=` the
  window is not shortened when the incoming recording has no frames before the cut (its `handleFrames`): the
  incoming shot simply starts at the cut, since unlike a push it is not needed earlier.
- **Geometry.** `src/compositor/whip.ts` (pure, shared by both engines): `smearPlace` gives each shot's shift,
  scale and opacity at a frame, sampled at frame centres; `smearEffect` gives the frame's smear; `flashShape` the
  lift's curve (fitted to the reference's luma: up in two frames, `((1 − p)/0.81)^1.3` down).
- **Sub-frame accumulation.** Every op of the video layer in the window carries one `SmearEffect`
  (`src/compositor/types.ts`), the cut-outs over its pictures (occluders) included. The renderer
  (`renderer/src/smear.rs`) takes the run of ops with the group, pictures and occluders alike, as one layer stack, so
  a person cut out over a clean plate smears with it. A whip (`linear`) draws the stack once per instant across
  the shutter, each copy shifted along the whip (evenly over ±½ of the smear), and averages them: each copy adds
  a 1/N share with `Plus` into a half-float layer, in about √N groups of about √N (in 1/48 shares the CPU backend
  lost dark values; in 1/7 shares it matches Metal); the average is then blurred along its line by half the
  copies' spacing so they join. A zoom (`radial`) draws the stack once and runs the zoom blur shader over it
  (`renderer/src/zoomblur.rs`, `shaders/zoom_blur.sksl`, the camera punch's own, [parallax.md § Moves](parallax.md#moves)):
  each pixel averages the layer along its line to the face, as if scaled by 1 → 1 + amount (only growing, so
  nothing reads past an edge), with a ±0.35° twist across the shutter and then a slight blur, so an edge through
  its centre, which scaling alone leaves sharp, does not show as a line. Until 2026-12-13 a zoom was drawn as up
  to 48 scaled copies too; the shader matches them at 44–54 dB PSNR on the kubecon zooms, without their steps,
  and draws the stack once instead of 48 times. Near the frame's edge the
  average is divided by its coverage, which repeats the edge pixels outward as a clamp would. The lift is the
  last step, `c + lift × (1 − c)`. All of it is canvas calls, so it records on the CPU backend and runs on Metal
  alike, and the native preview draws it with the same code.
- **Copies.** A linear smear gets one per 12 output px, 3 to 32: a 270 ms whip at 1080p is 15–32 copies a frame,
  and at 4K reaches 32 sooner. A radial one's `samples` only turns it on (above 1); the shader takes one tap per
  1.5 output px of the longest streak (at the corner furthest from its centre), 4 to 64.
- **Faces.** A zoom is centred on the face of the shot that owns the frame (the entry's median face bounds,
  mapped through its crop), else on the frame's centre.
- **Text.** A zoom to or from a shot with no face bounds (a slide or a screen recording, most likely text) smears
  0.08 instead of 0.2 and only over the middle half of the window, about the cut: at full strength the radial
  copies of big letters showed as stripes. The planner marks the phase (`text` on `SwitchPhase`, from the two
  sides' `faceBounds`). For a slide, `anim=whip-<dir>` is the other choice: its linear smear does not stripe.
- **Remotion** (`--engine=remotion`) gets an approximation: the same shift, scale and opacity with a plain CSS
  blur, no flash.
- **Sound.** The transition itself is silent. Its event is the incoming video entry's `enter` in
  `composition.json`: `{ type: "whip" | "zoom", durationMs, dir?, flash? }`, centred on the entry's `startMs`
  (the cut). Sound cues hang off that, as they do for push and slide: the SFX cues (branch `sfx-cues`,
  `src/sfx/cues.ts`) put a swipe on every video entry with an `enter`, peaking at the cut, so a whip or zoom gets
  one with no change. The references put none there (see the table).

### Render cost

Measured on the kubecon demo at 1080p, Metal (AMD Radeon Pro 5500M, a 4K camera recording): the same 32 frames
rendered from the script with its whips and zooms and from the same script with every switch a cut, three
rounds, median.

|                                   | 32 frames, with the switch | as cuts | extra per frame in the window     |
| --------------------------------- | -------------------------- | ------- | --------------------------------- |
| whip (8 frames, 15–32 copies)     | 4.00 s                     | 3.52 s  | +61 ms (a plain frame is ~110 ms) |
| zoom (10 frames, up to 48 copies) | 3.76 s                     | 3.10 s  | +65 ms (~97 ms)                   |

(The zoom row is the copies; the shader that replaced them is a single pass, see parallax.md § Cost.)

The copies redraw the frames already decoded, so the cost is drawing, not decoding: about 1.6× a plain frame
inside the window. Eight switches in a 33 s video (36 frames) add about 2 s to a 47 s render. The CPU backend
draws the same picture (to a level or two), more slowly.

### Choices

- **Smear, not push.** The references never show a seam crossing the frame: each shot stays almost in place
  under a smear far longer than its own movement, and the cut happens inside it. Drawing the motion small and the
  smear long gives that look; a push with motion blur gives a sliding seam instead.
- **Accumulation, not a Gaussian.** The push's directional Gaussian ([Design notes](#design-notes)) reads as soft
  focus at whip lengths (σ of 100 px and more); averaged copies keep the streaks of bright edges a whip shows.
- **Flash default 0.3, not 0.5.** The reference lifts a dark frame about 0.5 toward white; at that strength over a
  bright webcam frame the whip washes out. `flash=` sets it per script.

## Test footage

A good test bed is a two-source project: `VIDEO head` a camera recording and `VIDEO main` an already rendered deck video used as a plain file, so no deck render is needed. Put one switch of each kind in the script and use `studio clip <start-end>` around each; the clips land in the project's own out dir.

## Design notes

- **A `> switch` line near the top of the script** (`> switch fade 300`) is the usual way to set the default; it is a directive line, so it survives a re-cut and `motion reconcile`.
- **Motion blur** on the moving transitions is on by default (`> switch … blur=off` turns it off; [msm-spec](msm-spec.md#camera-switches-active-and-switch)). A 300 ms push at 30 fps crosses the frame in ten steps of up to 576 px (ease-in-out cubic peaks at 3× the mean), which reads as stepping.
  - Approach: a directional Gaussian per moving frame (`src/renderer/motion-blur.tsx`: an inline SVG `feGaussianBlur` with `stdDeviation` on the axis of motion, referenced by `filter: url(#…)`), sized from the central-difference velocity of the element's own position function at ±½ frame (`velocityAt`), through a `SHUTTER_ANGLE` of 90° (σ ≈ 0.07 × px moved per frame; 180° looked like a wash on a deck's text). A still element gets no filter property at all, so the DOM outside a move is unchanged. A push blurs the layer holding both shots (a per-shot blur left a soft dark seam where the two met); a slide blurs only the incoming shot; the PiP blurs its own box (the free corner's travel under `scale`, the whole box under `slide`); each list panel blurs itself from `usePanelVelocity` × its slide distance.
  - Rejected: `@remotion/motion-blur`'s `<CameraMotionBlur>` (10 time-shifted samples via `<Freeze>`, additive blend). On the push it showed ten discrete echoes of the deck text rather than a smear, sits ~0.7 frame ahead of the unblurred timing (its samples run from `t + 0.5` to `t + 0.95`), and cost ~0.4 s per moving frame against ~0.03 s for the filter (10 push frames: 8.2–9.1 s vs 4.5 s vs 4.4 s with no blur, bundle time included; see [render-performance](render-performance.md#motion-blur)). Not installed.
  - A `backdrop-filter` panel keeps its frosted look under the filter.
