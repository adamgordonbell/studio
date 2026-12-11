# Showcase cookbook: slides, screen captures and Studio in one video

Recipes for mixing slides, screen captures and the camera in one video. They came out of a set of
product-launch videos; "the demo" below is a two-minute deck-driven script from that work, which is not in
this repo. Its `style.css` and its components (`Flow.vue`, `Pipeline.vue`) are that deck's own: they are
described here as patterns to copy, not files to find. `Region`, `Hole`, `Clip` and `Over` are Studio's
(`deck/addon/components/`).

The way a video is built now, the deck as the whole frame, is [building-a-video.md](building-a-video.md);
every move of the camera's hole is `examples/morph/showcase.md`. How decks work underneath (notation,
materialize, caching): [deck-spec.md](deck-spec.md). This page is the recipes.

## When a slide, when a kit component

| Use a slide                          | Use a kit component (Remotion)                                              |
| ------------------------------------ | --------------------------------------------------------------------------- |
| lists, cards, recaps                 | anything floating over live video: name card, lower thirds, info-card piles |
| code: highlights, morphs, diffs      | captions                                                                    |
| boxes-and-arrows diagrams, pipelines | exact product UI (use a screen recording instead)                           |
| mock UI (chat, approval prompts)     |                                                                             |

A deck renders to an opaque video, so it can't float over the presenter. Everything else is cheaper as a slide:
markdown and CSS, re-timed in seconds because each click's motion is cached.

## Setting up a deck

A deck is a folder with a Slidev entry file. It needs no install of its own: Studio links it to its shared
Slidev install (`deck/` in this repo) and the entry names the add-on and theme in its headmatter
(`addons: [studio]`, `theme: studio`; [deck-spec.md § Declaration](deck-spec.md#declaration)). In a project,
`deck/slides.md` is a track named `deck` without a line; another entry is declared:

```
VIDEO deck deck/launch.md query=nocap
```

The deck is then a track like any other: `active deck`, `active deck pip=head pos=br`.

## Driving it from the script

```
It adds **more memory** and **provision concurrency**. It looks **reasonable**
> [1]: active deck pip=head pos=br
> [1]: slide 2:1          ← slide 2, already at click 1
> [2]: click              ← next click, on "provision concurrency"
> [3]: camera static zoom=1.35 origin="30% 72%"   ← Studio punches in on the slide
```

- `slide N` / `slide N:K` jump; `click` advances one. They fire 0.15 s early by default (`pad=` to change).
- The deck **keeps advancing while it's off screen**: cut to a screen recording and back, and it's on
  the right click. Every click has to be in the script, seen or not.
- Each slide's frontmatter needs `clicks: N` when a component reads `$clicks`.
- The deck renders at the output size; `STUDIO_OUTPUT=4k` gives a 4K deck, so text stays sharp.

## The recipes

**Pop-in on click.** `<div v-click="2">`. The bounce comes from `style.css` (`.slidev-vclick-target`).
`v-click="[1, 2]"` shows only for clicks 1–2 (the ✕ GLUE CODE stamp). `v-click.hide="2"` hides it on 2.

**Stepped line highlights.** ` ```ts {all|10|13-19} ` highlights on clicks 0, 1, 2; the rest dims.
Callouts with `v-click` share the same counter, so a highlight and its explanation land together.

**Code morph (magic-move).** Wrap blocks in ` ````md magic-move {lines: false} `. Each block is a step, and
each can carry its own highlight (` ```ts {10-11} `), so the morph and the highlight move together. `{at: 2}` holds the first block until click 2.

**Diagram with its own camera.** A `Flow.vue` component: nodes, edges, a `focus` list per step. Each click
adds what's described and the camera pushes in on it, then pulls back to the whole.
It's SVG, so it's sharp at any zoom, unlike Studio's camera on the slide video. The camera frames into a
`safe` area (default: clear of a bottom-right PiP), so nothing it zooms to lands behind the presenter. Node states (`ok` ✓ blue,
`fail` ✕ orange, `held` ⏸ violet: a glyph as well as a colour) flash when they change.

**Same diagram, different state.** `Pipeline.vue` draws one set of nodes two ways: `mode="build"` (stage
by stage) and `mode="run"` (a release: staging ✕, prod held, the guard lighting up). Draw a diagram once and
reuse it for the story's later beat.

**Mock UI.** Plain HTML/CSS (`.chat`, `.msg`, `.btn` in `style.css`), messages with `v-click`. Good for Slack/approval/notification beats; use a screen recording when it must be the real
product.

**Guard frame.** `.guard` with `:class="{ on: $clicks >= 6 }"`: a frame that lights up around what's
already on the slide, then a label pops onto its edge. Works for "all of this is inside your
guardrails". The title then swaps to the closing line (`.swap`: two spans stacked, `v-click.hide` / `v-click`
on the same click), which keeps it on screen instead of pushing a caption off the bottom.

**Studio on top of the deck.**

- `camera static zoom=1.35 origin="x% y%"`: punch into a slide region. Fine to about 1.4× at 1080p
  output; past that, make the slide bigger instead.
- `camera slowZoom breathe=off amount=0.05`: a slow push on a full-frame slide (the recap).
- `active deck` (no `pip=`) for a full-frame slide; `pip=head pos=br|tr|bl|tl` to keep the presenter in the corner.
  Keep slide content clear of the PiP corner.
- `shot <clip> dur=next` between slides: real product recordings and slides interleave on the same
  words.

## Regions: the slide leaves holes, Studio fills them

For split layouts (slide + screen recording + presenter, or any two of them), the **slide owns the layout**.
Put `<Region id="…"/>` (`deck/addon/components/Region.vue`) where a video goes and lay it out with CSS like anything
else. The deck renderer records each region's box, corners and opacity on every frame, and Studio puts
the video there:

```
> [1]: active deck pip=head pos=region:head                                ← the presenter in the "head" hole
> [1]: shot captures/c09-run-approval.waiting.mp4 pos=region:screen zoom=auto dur=next
```

- The video goes wherever the region goes: a `v-click` pop-in, a CSS transition on a click (the screen grows and the head shrinks to a circle, `border-radius: 50%`), the slide's fade.
- `zoom=auto` and `sync` work inside a region. The head keeps its face framing in any box shape.
- Previewing the deck alone shows a dashed outline with the region's name; in a render it's covered.
- A region name no slide has is a compile error that lists the regions the deck does have.
- A good template: a diagram strip on top, the screen bottom left, the head bottom right.
- `filter: blur(…)` on the region, or on anything around it, blurs the video in it.
- `<Region id="head" frame />`: the video keeps its full-frame size and place, and the region is a window onto it.
  A circle that grows from the centre is an iris; an edge that moves is a wipe.

### The deck as the picture: the camera in a hole the slide owns

With `> active deck pip=host pos=region:host` at the top of the script, the deck is on screen for the whole video
and the camera is wherever the current slide puts it. A slide with nothing but a full-frame region is the plain
camera. Every graphic is then a slide change (`> [n]: slide <name>`), and what the camera does as the graphic
arrives is the slide's CSS: fade the region's opacity and the camera dissolves into the slide; scale it and the
camera pushes in; blur it; open a `frame` region as a growing circle and the camera irises back.
A deck can wrap these in one component of its own, with a prop per move (`<Host fade />`,
`<Host :punch="2.4" />`, `<Host settle />`, `<Host iris :open="…" />`).

### One camera hole across slides: `<Hole>`

A `<Region>` belongs to its slide, so on a slide change the camera is in two boxes at once (the old slide's going,
the new one's coming) and a push shows it twice. `<Hole>` (`deck/addon/components/Hole.vue`) is a placeholder instead: the
add-on keeps one real region per hole id on screen across slides (`global-top.vue`), and each slide's `<Hole>`
says where it goes. Lay it out and style it like a region: position, size, `border-radius`, a `box-shadow` ring.

```
<Hole style="left:63%; top:20%; width:32%; height:60%; border-radius:22px; box-shadow:0 0 0 5px #b9a9f5" />
> active deck pip=head pos=region:host                       ← the script is unchanged
```

- **Slide to slide, both with a hole:** the hole morphs (size, place, corners, ring colour), whatever the slide's
  own transition does underneath. A fade or a push between two capture slides leaves the camera still.
- **To a slide with no `<Hole>`:** the camera goes out; on the next slide with one it comes back. As the PiP's
  `pip-anim`: `scale` (to 85% while fading, 250 ms out and 300 ms in), `fade`, or `none`.
- **Headmatter:** `holeMorph: 0.6` (seconds), `holeAnim: scale | fade | none`. `<Hole id="guest">` for a second hole.
- While the hole moves, Studio blends the face's framing from where the move set out to where it rests (no lurch
  as the box changes shape), and motion-blurs the camera by how fast the edges move.
- **Swapping captures:** put each capture on its own slide, as a `<Clip>` (the slide plays it) or as a `shot`
  in a differently named region (keeps `zoom=auto` and `sync`), and let the slide transition fade or push.
- Every move in one video: `examples/morph/showcase.md`.

A video that opens on a slide other than the deck's first plays that slide's entrance from frame 0. The deck's
first slide itself is settled before the video starts, so keep it empty when the opening has an entrance.

## Clips: footage the slide owns (a card on a moving background)

A slide can name its own footage: a looping background, a texture, a decorative clip.

```html
<Clip src="shared/shots/golden-bokeh.mp4" loop style="position: absolute; inset: 0" />
<Over> … the card's title and bullets … </Over>
```

- Clicking through the deck alone, the file plays in place. In a render, Studio plays the **real file** there (not a
  capture of it) for as long as the deck is the picture and the slide shows the clip, with the slide's `<Over>`
  content on top. Anything that should sit above the footage must be in `<Over>`.
- `src` is a path in the project, as a script writes it (`shared/…`, `brand/…`, or a file in `media/`), written out
  in the tag. Studio reads it from the deck's capture, which records each clip's file with its region. `loop` starts the file over at its
  end; without it the last frame holds. Two clips of the same file on one slide need an `id=`.
- A clip is a region underneath, so it moves, fades and rounds its corners with the slide's CSS. `pos=region:*`
  (the camera in "whatever hole the slide has") never lands in one.
- The split: decorative footage is design and belongs to the slide. The person on camera and screen recordings
  are the script's to place (`<Region>`).
- Not yet: clips on a `shot deck slide=…` card (only while the deck is the active picture), and a camera switch's
  crossfade does not fade the clip with the deck.

## Screen recordings

Product footage is recorded by a script, not by hand, so it can be re-shot after the demo changes:
`capture/` in Studio (`capture/README.md`). Scripts live with the video (`<video>/captures/*.ts`).

- **Record at 2x with a cursor log:** `supersample: 2, split: true` in the script's `clip()`. One clip per
  `rec.mark()`, plus `<id>.events.json`.
- **Zoom like Screen Studio:** `> [n]: shot captures/c10-approve.preview.mp4 zoom=auto dur=next`. Zooms come
  from the cursor log at compile time; `<id>.zoom.json` overrides them (`skip`, `wide`, `hold`, explicit
  `zooms`). One explicit zoom is enough for a small panel the cursor log misses.
- **A click on a word:** `> [7]: sync 11.2`: the clip's 11.2 s (the Approve press) lands on "approve".
- **A fixed push instead:** `shot clip.mp4 zoom=2 origin="88% 73%" zoomAt=10.2` for a clip without a log.
- **Labels:** `> [n]: title "…" pos=top` over a full-frame capture.

## Not built yet

- **The presenter cut out over a slide**, weather-presenter style, using the foreground mask Studio already supports.
