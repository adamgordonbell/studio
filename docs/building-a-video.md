# Building a video

How a talking-head video is built now: a Slidev deck is the whole frame, and the script says when things happen and what the camera does. The worked example is a product-launch video with two scripts: `launch.md` with `deck/launch.md`, and `agents.md` with `deck/agents.md`. That project is not in this repo; its lines are quoted here to show the shape. Notation: [msm-spec.md](msm-spec.md). How a deck is captured: [deck-spec.md](deck-spec.md). More recipes: [showcase-cookbook.md](showcase-cookbook.md).

## Principles

- **The deck is the frame.** It is on screen for the whole video. Each slide lays out the frame, and leaves holes where a source plays: `<Hole>` for the camera, `<Region>` for a screen capture or anything else Studio plays into the slide. The camera's hole persists across slides, so a slide change morphs it from one place and shape to the next.
- **What is drawn goes in the deck. What is filmed goes in the script.** Lists, cards, titles, diagrams, mock UI and the layout itself are slides. The cut, the camera's framing and zoom, which capture plays in a region, and its zoom and sync are cues in the script. The rule: if a decision needs the video's pixels, its words or its timing, it's the script's; if it's drawn, it's the deck's.
- **The script says when.** Every slide change and click is a cue on a spoken word. The slide says what that click looks like.
- **Clicks are the deck's only clock.** Studio captures a deck one click at a time, so a slide can't time anything across a click. A graphic's start and end are clicks.

## The worked split

### The header

`launch.md` declares the cut camera twice (the head, and the same recording as a background), the deck, and the kit of Remotion graphics:

```
VIDEO main launch/main.mp4 edits=launch/Host.edits.msm
VIDEO head launch/head.mp4 edits=launch/Host.edits.msm
VIDEO deck deck/launch.md query=nocap
KIT graphics

> captions off
> camera slowZoom breathe=off amount=0.06
> theme acme-head
> switch fade 300
> active deck pip=head pos=region:host
> slide full
```

`active deck pip=head pos=region:host` is set once and never changes: the deck is the picture, and the head plays in the slide's camera hole. `slide full` is the first layout.

### The deck: one slide per camera layout

`deck/launch.md` is only layouts. Each slide is named for where the head is, and has a `screen` hole for captures and a camera hole:

```
---
name: br
clicks: 0
---

<Hole id="screen" class="scr-full" />
<Hole class="pip-br" />
```

The classes are plain CSS in `deck/style.css` (`.pip-br { right: 4.85%; bottom: 4.35%; }`, 21% wide, round). The headmatter sets how a change moves: `transition: fade`, `holeMorph: 0.6`, `holeAnim: scale`. The slides are `full`, `br`, `tr`, `bl`, `tl`, `col` (the column a kit panel leaves) and `none` (no head).

### The script: layouts and captures on words

```
Here's **my app** that I need to make some changes to. Each stage has its **own stack** so that I can safely roll out changes. have **dev**, I have **staging**, and I have two **production** **environments**.
> [1]: slide br pad=0
> [1]: camera static
> [1]: shot stills/s-app-before.mp4 dur=next pos=region:screen
> [2]: shot launch/clips/stacks.mp4 dur=next pos=region:screen
> [3]: sync 1.33
> [4]: sync 3.51
```

On "my app" the head morphs from full frame to the bottom-right circle, the camera stops its slow zoom, and a capture fills the screen hole. Each `shot … dur=next pos=region:screen` holds until the next shot, so captures chain. `sync 1.33` puts the clip's 1.33 s moment on "dev".

### Content slides: what Studio used to draw

`agents.md` moves the lists and the card pile that Studio drew over the camera into the deck. The slide draws them over its camera hole, and that only shows because the components wrap themselves in `<Over>` (`CardPile.vue`, `CamList.vue`): the camera is laid over the slide's hole, so anything drawn inside the hole outside an `<Over>` is in the deck capture but never in the video. `motion deck-layout <script>` lists what a slide leaves under a hole.

```
---
name: pile
clicks: 6
---

<Hole class="cam-full" />
<CardPile :cards="[{ icon: 'cross', title: 'Failed updates' }, …]" :at="[1, 2, 3, 4, 5]" :to="6" />
```

The script clicks it on the words:

```
agent **watches for failed updates**. Other agents start on **an alert** or on **infrastructure drift**, or they run on **schedules**, or they do a **security check**.
> [1]: active deck pip=head pos=region:host
> [1]: slide pile pad=-0.755
> [1]: camera slowZoom breathe=off amount=0.06
> [1]: click pad=0
> [2]: click
> [3]: click
> [4]: click
> [5]: click pad=0
> [5]: click pad=1.25
```

### What stays in the script's kit

Remotion kit graphics still play over the frame or in its holes, unchanged: the name card (`graphic a0-name-card pos=full dur=6`), the panels with `beat`s (`graphic panel-stages-steps pos=full`), code scenes in the screen hole (`graphic glue-deploy-sh as=shot dur=next pos=region:screen`), and the end card (`slide none pad=0` then `graphic a11-end-card pos=full dur=7.5`). A slide change ends a graphic drawn over the frame.

### Slide or kit graphic, in the frame or out of it

Mixing is fine. A video can stay in the frame throughout (`launch.md`, `full.md`) or leave it for a full-screen capture with the head in a corner (`agents.md`: `active main pip=head pos=br`).

For something drawn, start with a slide. Use a kit graphic when the slide hits a limit:

- **It has to end at an exact moment.** A slide component starts leaving at its click, so its exit lands 0.3–0.5 s later than a graphic's, which has finished leaving at its end.
- **It runs on its own timer.** A timer cannot span clicks; a `dur=` in a deck becomes a click range plus a padded click.
- **It animates frame by frame against the video**, the way a code scene's beats do.

## Tricks

Each one is from the worked example's scripts and decks.

- **An extra click for an exit.** A slide graphic starts leaving at its click, so a graphic that should be gone by a word gets its own click before that word. The component takes the exit click as `:to` (`deck/agents.md`: `infra` has `:at="[0, 1]" :to="2"` with `clicks: 2`; `pile` has `:at="[1,2,3,4,5]" :to="6"` with `clicks: 6`), and the script places it with `pad=` off the last word: `> [5]: click pad=1.25` (`agents.md`, the pile), `> [4]: click pad=-0.92` and `> [5]: click pad=-2.02` (the infra slide).
- **A click range, not a timer.** A timer restarts at every click, because each click is captured on its own. A component shows from one click up to another: `useOn(from, to)` in `deck/components/on.ts`. An end in the middle of a phrase is a `click pad=` in the script.
- **A slide per camera layout, gone back to by name.** `slide br`, `slide full`, `slide col` over and over in `launch.md`, against seven slides in `deck/launch.md`. The script reads like the old `active main pip=head pos=br` switches did.
- **Leave a slide with v-clicks forward.** Going back to an earlier slide plays the one you leave backwards: its `v-click` items un-play during the fade. `deck/agents.md` has a second camera slide, `head-again`, after the Slack slide, instead of going back to `head`. A slide whose components read `$clicks` does not have this problem.
- **Change slide and camera on the same word.** `> [1]: slide br pad=0` with `> [1]: camera static` (`launch.md`, throughout). Deck cues default to 0.15 s early; `pad=0` lands the morph with the camera change.
- **Mark a click in the words with italic.** After a `slide` cue, each `_italic_` phrase clicks by itself; a `**bold**` phrase never does, so a bold placed for a zoom or a sound can't move the deck. Written `click`/`step` cues and italic clicks add up in time order, so one paragraph can mix them: italic where the click sits on a word, a written `click pad=…` where it doesn't.
- **Chain captures with `dur=next`.** Each `shot … dur=next pos=region:screen` holds until the next shot or camera switch (`launch.md`, `full.md`).
- **Land a capture's moment on a word.** `sync <s>` after a shot: `> [12]: shot launch/clips/r12-approve.mp4 dur=next zoom=2 origin="88% 73%" zoomAt=10.2 pos=region:screen` then `> [12]: sync 11.2` (`launch.md`): the Approve click lands on the word, with a punch-in on the button.
- **Close a kit beat on a word.** `> [1]: beat end pad=0` (`agents.md`) ends a kit code scene's last beat exactly on the word.
- **Prefix component CSS classes.** The kit deck's global CSS (`.title`, `.card`) leaks into components; so give a component's classes a prefix, and so do Slidev's UnoCSS utilities: a state class named `fixed`, `hidden`, `flex` or `absolute` gets `position: fixed`, `display: none` and the rest. A `.fixed` on temporal-short-c's merged SQL rows made all three `position: fixed`, so they drew on top of each other however the slide was reached. The deck build warns about both.
- **Let a slide place the captions.** `> caption-style tiktok pos=region:captions y=80`, and a slide that wants them elsewhere draws `<Region id="captions" class="…" />` where they go. Slides without the region leave them at `y=`.
- **Move the camera while a slide stays.** A click on the slide moves its hole: `examples/morph/showcase.md`, the `make-room` slide, and `deck/full.md`'s `full-col` (`<Hole :class="$clicks >= 1 ? 'cam-col-r' : 'cam-full'" />`).

## Examples

- `examples/morph/showcase.md`: every move of the camera's hole in one render.

## Not built

- A slide can't time across a click (above). A cue like `click dur=4` that adds the ending click itself is the smallest fix.
- An arrow drawn by a slide over a capture doesn't follow the capture's `zoom=auto`, and the over layer stays put when its deck pushes away.
- No verb zooms the whole slide while a camera hole is up: a zoom acts on the camera then.
- A flash out to the plain camera can't be declared: the camera slide is gone back to by name, and `transition: flash` only plays going forward.
- A deck's over content shows only while the deck is the active source.
