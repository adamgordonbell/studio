# slides

The deck as the whole frame ([docs/building-a-video.md](../../docs/building-a-video.md)), in 16:9 and 9:16, on the
KubeCon promo's take: each slide lays out the frame and leaves a hole for the camera, and a camera inside the slide
(`SceneCam`) moves to what is being talked about.

| Script | What it shows |
|---|---|
| `slides.md` | 16:9 (`deck/landscape.md`): the camera full frame, in a column, in a circle, in a `<Region id="host">` card; a race record that builds per italic phrase under a whole-slide push and drift; focus points that ease to each box of a diagram and back out; focus points keyed by step name; a line `<Over>` the camera at the end |
| `slides-vertical.md` | The same video in 9:16 (`deck/portrait.md`): the camera a band under the slide's content, the diagram stacked and framed into the top of the frame, captions in each slide's captions region |

`active deck pip=head pos=region:*` is set once: the deck is the picture for the whole video, and the camera plays
in whatever hole the slide has. A `slide` cue on a line of its own above a paragraph brings that slide on, and each
`_italic_` phrase in the paragraph is its next click.

## The in-slide camera: `deck/components/SceneCam.vue`

A slide's content inside `<SceneCam>` is filmed by a camera that moves inside the slide. Two modes:

- **Push and drift**, with no `shots`: the slide pushes in slowly from when it comes on and drifts, so a slide with
  nothing to point at never holds still. `<SceneCam :push="[1.08, 1, -2]" :over="7" origin="20% 30%">`.
- **Shots**: mark elements `data-focus="name"`, and say which one the camera frames from each click (a click number
  or a step name from the slide's `steps:`). It eases there, framing the element to `fill` of the frame without
  showing the slide's edges, and drifts while it holds. `null` is the wide shot, `a+b` frames two together, `a@0.6`
  at another fill; `view="[0, 0.85]"` frames into a band of the frame (above the captions, or the camera).

```
<SceneCam :shots="{ 0: null, 1: 'phone', 2: 'cluster', 3: 'agent', 4: null }" :view="[0, 0.85]">
  <CoachMap />
</SceneCam>
```

Boxes are measured from the page after each click renders, so a build that adds or moves an element is framed where
it lands. The timing is all CSS transitions and animations, which run on Studio's virtual capture clock.

The camera footage (`media/host.mp4`) is the take from `examples/kubecon-promo`, under a second DVC pointer.

```sh
dvc pull -R examples/slides
cd examples/slides
../../bin/studio --dev render slides            # out/slides.mp4
../../bin/studio --dev render slides-vertical   # out/slides-vertical.mp4
```
