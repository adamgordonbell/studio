# Transitions: PiP and camera switches

How camera switches (`> active …`) and the PiP animate. Notation — `> switch <type> [ms] [pip=<type>] [blur=off]`, `anim=` and `pip-anim=` on `> active` — is in [msm-spec § Camera switches](msm-spec.md#camera-switches-active-and-switch); this doc covers the behaviour behind it and the reasons for it.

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
- **Types.** `cut` shows the incoming shot at the cut. `fade` crossfades. `push` moves both shots together, with the new one pushing the old one out. `slide` brings the new shot in over the old one, which stays put.
- **Direction.** `dir` on `anim=push-<dir>` / `slide-<dir>` is the direction the incoming shot moves (Keynote convention). A bare `push` or `slide` picks it automatically: away from the host (the first `VIDEO`) = `left` (enters from the right), back = `right`, so going in and coming back mirror each other.
- **Edits.** With `cuts=`/`edits=` the frames before a keep were cut, so the incoming half of a transition is shortened to the handle available inside the keep rather than showing them (`stampSwitchHandles` in `src/pipeline.ts`).

## Test footage

A good test bed is a two-source project: `VIDEO head` a camera recording and `VIDEO main` an already rendered deck video used as a plain file, so no deck render is needed. Put one switch of each kind in the script and use `studio clip <start-end>` around each; the clips land in the project's own out dir.

## Design notes

- **A `> switch` line near the top of the script** (`> switch fade 300`) is the usual way to set the default; it is a directive line, so it survives a re-cut and `motion reconcile`.
- **Motion blur** on the moving transitions is on by default (`> switch … blur=off` turns it off; [msm-spec](msm-spec.md#camera-switches-active-and-switch)). A 300 ms push at 30 fps crosses the frame in ten steps of up to 576 px (ease-in-out cubic peaks at 3× the mean), which reads as stepping.
  - Approach: a directional Gaussian per moving frame (`src/renderer/motion-blur.tsx`: an inline SVG `feGaussianBlur` with `stdDeviation` on the axis of motion, referenced by `filter: url(#…)`), sized from the central-difference velocity of the element's own position function at ±½ frame (`velocityAt`), through a `SHUTTER_ANGLE` of 90° (σ ≈ 0.07 × px moved per frame; 180° looked like a wash on a deck's text). A still element gets no filter property at all, so the DOM outside a move is unchanged. A push blurs the layer holding both shots (a per-shot blur left a soft dark seam where the two met); a slide blurs only the incoming shot; the PiP blurs its own box (the free corner's travel under `scale`, the whole box under `slide`); each list panel blurs itself from `usePanelVelocity` × its slide distance.
  - Rejected: `@remotion/motion-blur`'s `<CameraMotionBlur>` (10 time-shifted samples via `<Freeze>`, additive blend). On the push it showed ten discrete echoes of the deck text rather than a smear, sits ~0.7 frame ahead of the unblurred timing (its samples run from `t + 0.5` to `t + 0.95`), and cost ~0.4 s per moving frame against ~0.03 s for the filter (10 push frames: 8.2–9.1 s vs 4.5 s vs 4.4 s with no blur, bundle time included; see [render-performance](render-performance.md#motion-blur)). Not installed.
  - A `backdrop-filter` panel keeps its frosted look under the filter.
